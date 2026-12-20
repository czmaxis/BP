/**
 * Orchestrátor a metodika měření pro Kategorii 1: Výkon HTTP serveru (01-http).
 *
 * Zajišťuje:
 * 1. Spuštění čerstvého procesu (příp. kontejneru) testovaného HTTP serveru (Node.js, Deno, Bun)
 *    před každým jednotlivým během (`fresh-process-per-run`) a jeho korektní ukončení s kontrolou uvolnění portu.
 * 2. Souvislé 45s zátěžové běhy (N = 10) z odděleného klientského procesu bez zahazovaného warmupu
 *    a bez umělých stabilizačních pauz, se záznamem 1sekundové časové řady (`timeSeries`)
 *    a bezalokačních sekundových histogramů latencí (`latencyHistogram`) od 1. sekundy pro EDA.
 * 3. Sběr RSS paměti striktně mimo měřenou zátěž přes endpoint GET /metrics (nulový Observer Effect).
 * 4. Výpočet předběžných souhrnných statistik (aritmetický průměr pro RPS/MB/s, přesné sloučení
 *    sekundových histogramů při volitelném ořezu `trimInitialCount`, medián p50, IQR, p95, p99, σ)
 *    a export do results/http_raw_<runtime>.json a results/http_summary_<runtime>.json.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportBenchmarkResults, fileExists } from "./fs-helper.js";
import { ECHO_REQUEST_BODY } from "./http-data.js";
import {
  decodeSparseLatencyHistogramInto,
  HISTOGRAM_BUCKET_COUNT,
  LATENCY_HISTOGRAM_SCHEMA,
  summarizeLatencyHistogram,
} from "./http-load-client.js";
import { logInfo, logSection } from "./logger.js";
import { resolveBinary, runExternalCommand } from "./process.js";
import { bytesToMB, calculateStats, round } from "./stats.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Dotáže se na interní endpoint GET /metrics běžícího HTTP serveru (mimo měřenou zátěž).
 */
export function fetchServerMetrics(host, port, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: host,
        port,
        path: "/metrics",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Endpoint /metrics vrátil stav ${res.statusCode}`));
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Timeout při dotazu na /metrics"));
    });
    req.on("error", reject);
  });
}

/**
 * Spustí HTTP server daného prostředí jako samostatný podproces a vyčká, dokud nezačne odpovídat na /metrics.
 */
export async function startHttpServerProcess({
  runtimeKey,
  command,
  args,
  cwd,
  host,
  port,
  startupTimeoutMs = 15000,
}) {
  const child = spawn(command, args, {
    cwd,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: host,
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });

  let stderrLog = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderrLog += chunk;
  });

  let exitedEarly = false;
  let exitCode = null;
  child.on("exit", (code) => {
    exitedEarly = true;
    exitCode = code;
  });

  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (exitedEarly) {
      throw new Error(
        `HTTP server (${runtimeKey}) předčasně skončil s kódem ${exitCode}.\n${stderrLog}`,
      );
    }
    try {
      const metrics = await fetchServerMetrics(host, port, 1000);
      return { child, initialMetrics: metrics };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  await stopHttpServerProcess(child);
  throw new Error(
    `Timeout (${startupTimeoutMs} ms) při čekání na start HTTP serveru (${runtimeKey}) na http://${host}:${port}.\n${stderrLog}`,
  );
}

/**
 * Vyčká, dokud nebude TCP port na daném hostiteli uvolněn po ukončení předchozí instance serveru.
 */
export async function waitForPortClosed(host, port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const isOpen = await new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(250);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
      socket.connect(port, host);
    });

    if (!isOpen) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Korektně ukončí proces HTTP serveru (SIGTERM -> SIGKILL) a vyčká na uvolnění prostředků.
 */
export async function stopHttpServerProcess(child) {
  if (!child || child.exitCode !== null || child.killed) {
    return;
  }

  await new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Proces již skončil
      }
      resolve();
    }, 2000);

    child.once("exit", () => {
      clearTimeout(forceTimer);
      resolve();
    });

    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
  });
}

/**
 * Detekuje dostupný zátěžový nástroj (výchozí: builtin-net-keepalive s 1s časovou řadou).
 */
export async function detectHttpLoadTool(
  preferredTool = "builtin",
  projectRoot,
) {
  if (preferredTool === "builtin") {
    return { type: "builtin", bin: process.execPath };
  }

  if (preferredTool === "autocannon" || preferredTool === "auto") {
    const localAutocannon = path.join(
      projectRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "autocannon.cmd" : "autocannon",
    );
    if (await fileExists(localAutocannon)) {
      return { type: "autocannon", bin: localAutocannon };
    }
    const pathAutocannon = await resolveBinary("autocannon");
    if (pathAutocannon) {
      return { type: "autocannon", bin: pathAutocannon };
    }
    if (preferredTool === "autocannon") {
      logInfo(
        'Nástroj "autocannon" nebyl v systému nalezen, přepínám na izolovaný proces builtin-net-keepalive.',
      );
    }
  }

  if (preferredTool === "wrk" || preferredTool === "auto") {
    const wrkBin = await resolveBinary("wrk");
    if (wrkBin) {
      return { type: "wrk", bin: wrkBin };
    }
    if (preferredTool === "wrk") {
      logInfo(
        'Nástroj "wrk" nebyl v systému nalezen, přepínám na izolovaný proces builtin-net-keepalive.',
      );
    }
  }

  return { type: "builtin", bin: process.execPath };
}

/**
 * Spustí zátěžový test v samostatném externím procesu a vrátí sjednocený výsledek včetně 1s `timeSeries`.
 */
export async function executeExternalLoadRun({
  loadTool,
  url,
  method = "GET",
  body = null,
  connections = 50,
  durationSec = 45,
  sampleIntervalSec = 1,
  pipelining = 1,
  projectRoot,
}) {
  if (loadTool.type === "autocannon") {
    const args = [
      "--json",
      "-c",
      String(connections),
      "-d",
      String(durationSec),
      "-p",
      String(pipelining),
      "-m",
      method,
    ];
    if (body) {
      args.push("-H", "Content-Type: application/json", "-b", body);
    }
    args.push(url);

    const { stdout } = await runExternalCommand(loadTool.bin, args, {
      silent: true,
      cwd: projectRoot,
      shell: loadTool.bin.endsWith(".cmd"),
    });
    const ac = JSON.parse(stdout.trim());

    return {
      tool: "autocannon",
      durationSec: round(ac.duration || durationSec, 3),
      sampleIntervalSec,
      connections,
      totalRequests: ac.requests?.total ?? ac["2xx"] ?? 0,
      rps: round(ac.requests?.average ?? ac.requests?.mean ?? 0, 2),
      totalBytes: ac.throughput?.total ?? 0,
      throughputMBps: round(bytesToMB(ac.throughput?.average ?? 0), 3),
      errors: (ac.errors ?? 0) + (ac.timeouts ?? 0) + (ac.non2xx ?? 0),
      timeouts: ac.timeouts ?? 0,
      latency: {
        min: round(ac.latency?.min ?? 0, 3),
        p50: round(ac.latency?.p50 ?? 0, 3),
        p95: round(ac.latency?.p97_5 ?? ac.latency?.p90 ?? 0, 3),
        p99: round(ac.latency?.p99 ?? 0, 3),
        max: round(ac.latency?.max ?? 0, 3),
        mean: round(ac.latency?.average ?? ac.latency?.mean ?? 0, 3),
        stdDev: round(ac.latency?.stddev ?? 0, 3),
      },
      timeSeries: [],
    };
  }

  if (loadTool.type === "wrk" && method === "GET" && !body) {
    const args = [
      "-t4",
      `-c${connections}`,
      `-d${durationSec}s`,
      "--latency",
      url,
    ];
    const { stdout } = await runExternalCommand(loadTool.bin, args, {
      silent: true,
      cwd: projectRoot,
      shell: false,
    });

    const parseTimeMs = (str) => {
      if (!str) return 0;
      const m = /([\d.]+)\s*(us|ms|s)/.exec(str.trim());
      if (!m) return 0;
      const val = Number.parseFloat(m[1]);
      if (m[2] === "us") return val / 1000;
      if (m[2] === "s") return val * 1000;
      return val;
    };

    const rpsMatch = /Requests\/sec:\s*([\d.]+)/i.exec(stdout);
    const rps = rpsMatch ? Number.parseFloat(rpsMatch[1]) : 0;
    const latMatch = /Latency\s+([\d.]+\w+)\s+([\d.]+\w+)\s+([\d.]+\w+)/i.exec(
      stdout,
    );
    const p50Match = /50%\s+([\d.]+\w+)/i.exec(stdout);
    const p90Match = /90%\s+([\d.]+\w+)/i.exec(stdout);
    const p99Match = /99%\s+([\d.]+\w+)/i.exec(stdout);
    const totalReq = Math.round(rps * durationSec);

    return {
      tool: "wrk",
      durationSec,
      sampleIntervalSec,
      connections,
      totalRequests: totalReq,
      rps: round(rps, 2),
      totalBytes: 0,
      throughputMBps: 0,
      errors: 0,
      timeouts: 0,
      latency: {
        min: 0,
        p50: round(parseTimeMs(p50Match?.[1]), 3),
        p95: round(parseTimeMs(p90Match?.[1]), 3),
        p99: round(parseTimeMs(p99Match?.[1]), 3),
        max: round(parseTimeMs(latMatch?.[3]), 3),
        mean: round(parseTimeMs(latMatch?.[1]), 3),
        stdDev: round(parseTimeMs(latMatch?.[2]), 3),
      },
      timeSeries: [],
    };
  }

  // Samostatný externí proces core/http-load-client.js se záznamem 1s časové řady (timeSeries)
  const loadClientScript = path.join(__dirname, "http-load-client.js");
  const args = [
    loadClientScript,
    `--url=${url}`,
    `--method=${method}`,
    `--connections=${connections}`,
    `--duration=${durationSec}`,
    `--sample-interval=${sampleIntervalSec}`,
  ];
  if (body) {
    args.push(`--body=${body}`);
  }

  const { stdout } = await runExternalCommand(process.execPath, args, {
    silent: true,
    cwd: projectRoot,
    shell: false,
  });

  return JSON.parse(stdout.trim());
}

/**
 * Vypočítá standardizovaný objekt metrik pro jeden souvislý běh HTTP benchmarku
 * (včetně sekundové časové řady `timeSeries` od 1. sekundy zátěže).
 */
export function computeHttpIterationMetrics({
  iterationIndex,
  serverPid = null,
  elapsedSinceStartMs,
  loadResult,
  rssBeforeBytes,
  rssAfterBytes,
}) {
  const rssPeakBytes = Math.max(rssBeforeBytes, rssAfterBytes);

  return {
    run: iterationIndex,
    iteration: iterationIndex,
    serverPid,
    elapsedSinceStartMs: round(elapsedSinceStartMs, 3),
    durationSec: loadResult.durationSec,
    sampleIntervalSec: loadResult.sampleIntervalSec ?? 1,
    connections: loadResult.connections,
    totalRequests: loadResult.totalRequests,
    rps: round(loadResult.rps, 2),
    throughputMBps: round(loadResult.throughputMBps, 3),
    latencyP50Ms: round(loadResult.latency.p50, 3),
    latencyP95Ms: round(loadResult.latency.p95, 3),
    latencyP99Ms: round(loadResult.latency.p99, 3),
    latencyMeanMs: round(loadResult.latency.mean, 3),
    latencyStdDevMs: round(loadResult.latency.stdDev, 3),
    latencyMinMs: round(loadResult.latency.min, 3),
    latencyMaxMs: round(loadResult.latency.max, 3),
    errors: loadResult.errors,
    timeouts: loadResult.timeouts ?? 0,
    rssBeforeBytes,
    rssAfterBytes,
    rssPeakBytes,
    rssBeforeMB: round(bytesToMB(rssBeforeBytes), 3),
    rssAfterMB: round(bytesToMB(rssAfterBytes), 3),
    rssPeakMB: round(bytesToMB(rssPeakBytes), 3),
    rssDeltaMB: round(bytesToMB(rssAfterBytes - rssBeforeBytes), 3),
    timeSeries: Array.isArray(loadResult.timeSeries)
      ? loadResult.timeSeries
      : [],
  };
}

/**
 * Pokud je v konfiguraci zadán nenulový offset `trimInitialCount` (počet úvodních sekund k oříznutí),
 * sloučí sekundové histogramy latencí (`latencyHistogram`) a přesné součtové momenty zbývajících
 * tiků v `timeSeries` a vypočítá matematicky exaktní percentily p50, p95, p99, průměr a σ
 * (bez nepřesného průměrování sekundových percentilů). Při výchozím `trimInitialCount = 0`
 * vrací kompletní nezkrácený běh.
 */
export function projectRunWithOptionalTrim(runItem, trimInitialSeconds = 0) {
  if (
    !trimInitialSeconds ||
    trimInitialSeconds <= 0 ||
    !Array.isArray(runItem.timeSeries) ||
    runItem.timeSeries.length <= trimInitialSeconds
  ) {
    return runItem;
  }

  const keptTicks = runItem.timeSeries.slice(trimInitialSeconds);
  const sampleInterval = runItem.sampleIntervalSec ?? 1;
  const trimmedPrefixEndMs =
    runItem.timeSeries[trimInitialSeconds - 1]?.elapsedSinceStartMs ??
    trimInitialSeconds * sampleInterval * 1000;
  const lastTickEndMs =
    keptTicks[keptTicks.length - 1]?.elapsedSinceStartMs ??
    trimmedPrefixEndMs + keptTicks.length * sampleInterval * 1000;
  const durationSec = Math.max(
    0.001,
    (lastTickEndMs - trimmedPrefixEndMs) / 1000,
  );

  const totalRequests = keptTicks.reduce((acc, t) => acc + t.requests, 0);
  const totalBytes = keptTicks.reduce((acc, t) => acc + t.bytes, 0);

  const mergedHist = new Uint32Array(HISTOGRAM_BUCKET_COUNT);
  let histSamples = 0;
  let sumMs = 0;
  let sumSqMs2 = 0;
  let hasExactMoments = true;
  let exactMin = Number.POSITIVE_INFINITY;
  let exactMax = 0;

  for (const t of keptTicks) {
    if (t.requests <= 0) continue;
    if (typeof t.latencyHistogram === "string" && t.latencyHistogram.length > 0) {
      histSamples += decodeSparseLatencyHistogramInto(
        t.latencyHistogram,
        mergedHist,
      );
    }
    if (
      typeof t.latencySumMs === "number" &&
      typeof t.latencySumSqMs2 === "number"
    ) {
      sumMs += t.latencySumMs;
      sumSqMs2 += t.latencySumSqMs2;
    } else {
      hasExactMoments = false;
    }
    if (
      typeof t.latencyMinMs === "number" &&
      t.latencyMinMs >= 0 &&
      t.latencyMinMs < exactMin
    ) {
      exactMin = t.latencyMinMs;
    }
    if (typeof t.latencyMaxMs === "number" && t.latencyMaxMs > exactMax) {
      exactMax = t.latencyMaxMs;
    }
  }

  if (histSamples > 0) {
    const exactLat = summarizeLatencyHistogram(mergedHist, {
      count: histSamples,
      sum: hasExactMoments ? sumMs : undefined,
      sumSq: hasExactMoments ? sumSqMs2 : undefined,
      min: Number.isFinite(exactMin) ? exactMin : undefined,
      max: exactMax > 0 ? exactMax : undefined,
    });

    return {
      ...runItem,
      durationSec: round(durationSec, 3),
      totalRequests,
      rps: round(totalRequests / durationSec, 2),
      throughputMBps: round(bytesToMB(totalBytes) / durationSec, 3),
      latencyMinMs: exactLat.min,
      latencyP50Ms: exactLat.p50,
      latencyP95Ms: exactLat.p95,
      latencyP99Ms: exactLat.p99,
      latencyMaxMs: exactLat.max,
      latencyMeanMs: exactLat.mean,
      latencyStdDevMs: exactLat.stdDev,
    };
  }

  // Záložní cesta pro případná externí/starší data bez sekundových histogramů
  const activeTicks = keptTicks.filter((t) => t.requests > 0);
  const avgTickMetric = (key) =>
    activeTicks.length > 0
      ? activeTicks.reduce((acc, t) => acc + Number(t[key] ?? 0), 0) /
        activeTicks.length
      : 0;

  return {
    ...runItem,
    durationSec: round(durationSec, 3),
    totalRequests,
    rps: round(totalRequests / durationSec, 2),
    throughputMBps: round(bytesToMB(totalBytes) / durationSec, 3),
    latencyP50Ms: round(avgTickMetric("latencyP50Ms"), 3),
    latencyP95Ms: round(avgTickMetric("latencyP95Ms"), 3),
    latencyP99Ms: round(avgTickMetric("latencyP99Ms"), 3),
    latencyMeanMs: round(avgTickMetric("latencyMeanMs"), 3),
    latencyMaxMs: round(
      activeTicks.reduce(
        (mx, t) => Math.max(mx, Number(t.latencyMaxMs ?? 0)),
        0,
      ),
      3,
    ),
  };
}

/**
 * Sestaví předběžné souhrnné statistiky z N souvislých běhů pro daný HTTP endpoint.
 * U HTTP testů s fixním časovým oknem zůstává zachován aritmetický průměr (`useHarmonicMean: false`).
 */
export function buildHttpScenarioSummary(
  endpointDef,
  rawIterations,
  httpConfig,
) {
  const trimInitialCount = httpConfig.trimInitialCount ?? 0;
  const evaluatedRuns = rawIterations.map((item) =>
    projectRunWithOptionalTrim(item, trimInitialCount),
  );

  const metricDefs = [
    { key: "rps", lowerIsBetter: false, useHarmonicMean: false },
    { key: "throughputMBps", lowerIsBetter: false, useHarmonicMean: false },
    { key: "totalRequests", lowerIsBetter: false, useHarmonicMean: false },
    { key: "latencyP50Ms", lowerIsBetter: true, useHarmonicMean: false },
    { key: "latencyP95Ms", lowerIsBetter: true, useHarmonicMean: false },
    { key: "latencyP99Ms", lowerIsBetter: true, useHarmonicMean: false },
    { key: "latencyMeanMs", lowerIsBetter: true, useHarmonicMean: false },
    { key: "latencyMaxMs", lowerIsBetter: true, useHarmonicMean: false },
    { key: "rssBeforeMB", lowerIsBetter: true, useHarmonicMean: false },
    { key: "rssAfterMB", lowerIsBetter: true, useHarmonicMean: false },
    { key: "rssPeakMB", lowerIsBetter: true, useHarmonicMean: false },
    {
      key: "rssDeltaMB",
      lowerIsBetter: true,
      useHarmonicMean: false,
      isDifferential: true,
    },
  ];

  const metricsSummary = {};
  for (const {
    key,
    lowerIsBetter,
    useHarmonicMean,
    isDifferential = false,
  } of metricDefs) {
    const values = evaluatedRuns.map((item) => Number(item[key]));
    metricsSummary[key] = calculateStats(values, 3, {
      lowerIsBetter,
      useHarmonicMean,
      isDifferential,
    });
  }

  return {
    scenarioId: endpointDef.id,
    name: endpointDef.name,
    description: endpointDef.description,
    warmupStrategy: "continuous-recorded-for-eda",
    serverLifecycle: "fresh-process-per-run",
    stabilizationPauseRemoved: true,
    preliminarySummary: true,
    trimInitialCount,
    summaryNote:
      trimInitialCount > 0
        ? `Předběžné statistiky po oříznutí úvodních ${trimInitialCount} s z každého běhu. Finální určení ustáleného stavu probíhá v EDA nad http_raw_<runtime>.json.`
        : "Předběžné statistiky nad kompletním nezkráceným záznamem (trimInitialCount = 0). Finální oříznutí náběhové fáze probíhá až v EDA nad http_raw_<runtime>.json.",
    config: {
      method: endpointDef.method,
      path: endpointDef.path,
      connections: httpConfig.connections,
      runs: rawIterations.length,
      durationSeconds: httpConfig.durationSeconds,
      targetSteadyStateSeconds: httpConfig.targetSteadyStateSeconds ?? 30,
      sampleIntervalSeconds: httpConfig.sampleIntervalSeconds ?? 1,
    },
    runs: rawIterations.length,
    iterations: rawIterations.length,
    durationSeconds: httpConfig.durationSeconds,
    targetSteadyStateSeconds: httpConfig.targetSteadyStateSeconds ?? 30,
    sampleIntervalSeconds: httpConfig.sampleIntervalSeconds ?? 1,
    metrics: metricsSummary,
  };
}

/**
 * Vypíše průběh jednoho souvislého HTTP běhu do konzole.
 */
export function logHttpIteration(current, total, metrics) {
  const indexStr = `${String(current).padStart(2, " ")}/${String(total).padStart(2, " ")}`;
  const ticksCount = metrics.timeSeries?.length ?? 0;
  console.log(
    `  [BĚH ${indexStr}] ` +
      `RPS: ${metrics.rps.toFixed(1).padStart(9, " ")} req/s | ` +
      `Tok: ${metrics.throughputMBps.toFixed(2).padStart(6, " ")} MB/s | ` +
      `p50: ${metrics.latencyP50Ms.toFixed(2).padStart(6, " ")} ms | ` +
      `p95: ${metrics.latencyP95Ms.toFixed(2).padStart(6, " ")} ms | ` +
      `p99: ${metrics.latencyP99Ms.toFixed(2).padStart(6, " ")} ms | ` +
      `Tiky: ${String(ticksCount).padStart(2, " ")}×1s | ` +
      `RSS po: ${metrics.rssAfterMB.toFixed(1)} MB`,
  );
}

/**
 * Vypíše souhrnnou statistickou tabulku pro jeden HTTP endpoint do konzole.
 */
export function logHttpScenarioSummary(scenarioTitle, summary) {
  console.log(
    `\n  Předběžné souhrnné výsledky (nezkrácený záznam pro EDA) – ${scenarioTitle} (Běhy = ${summary.runs} × ${summary.durationSeconds}s):`,
  );
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );

  const formatRow = (label, stats, unit) =>
    `  ${label.padEnd(20, " ")} | ` +
    `p50: ${String(stats.p50.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `IQR: ${String(stats.iqr.toFixed(2)).padStart(8, " ")} ${unit} | ` +
    `p95: ${String(stats.p95.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `p99: ${String(stats.p99.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `Ø: ${String(stats.mean.toFixed(2)).padStart(9, " ")} ± ${String(stats.stdDev.toFixed(2)).padStart(7, " ")} ${unit}`;

  console.log(formatRow("Propustnost (RPS)", summary.metrics.rps, "req/s"));
  console.log(
    formatRow("Datový tok", summary.metrics.throughputMBps, "MB/s "),
  );
  console.log(formatRow("Latence p50", summary.metrics.latencyP50Ms, "ms   "));
  console.log(formatRow("Latence p95", summary.metrics.latencyP95Ms, "ms   "));
  console.log(
    formatRow("Latence p99 (Tail)", summary.metrics.latencyP99Ms, "ms   "),
  );
  console.log(
    formatRow("Průměrná latence", summary.metrics.latencyMeanMs, "ms   "),
  );
  console.log(formatRow("Paměť RSS (po)", summary.metrics.rssAfterMB, "MB   "));
  console.log(
    formatRow("Paměť RSS (špička)", summary.metrics.rssPeakMB, "MB   "),
  );
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );
}

/**
 * Spustí kompletní HTTP benchmark (všechny povolené endpointy) pro jedno běhové prostředí.
 */
export async function runHttpBenchmarkForRuntime({
  runtimeTarget,
  httpConfig,
  loadTool,
  projectRoot,
  resultsDir,
}) {
  const { host, port } = httpConfig;
  const runsCount = httpConfig.runs ?? 10;
  const durationSeconds = httpConfig.durationSeconds ?? 45;
  const targetSteadyStateSeconds = httpConfig.targetSteadyStateSeconds ?? 30;
  const sampleIntervalSeconds = httpConfig.sampleIntervalSeconds ?? 1;
  const trimInitialCount = httpConfig.trimInitialCount ?? 0;

  logSection(
    `BENCHMARK KATEGORIE 1: VÝKON HTTP SERVERU (${runtimeTarget.label.toUpperCase()})`,
  );
  logInfo(
    `Konfigurace zátěže (souvislý záznam pro EDA, čerstvý proces serveru pro každý běh): Nástroj = ${loadTool.type}, Spojení = ${httpConfig.connections}, Běhy = ${runsCount} × ${durationSeconds}s (cíl steady-state: ${targetSteadyStateSeconds}s, vzorkování: ${sampleIntervalSeconds}s)`,
  );

  let environment = null;
  const allRawScenarios = {};
  const allSummaryScenarios = {};

  const endpointKeys = Object.keys(httpConfig.endpoints);
  for (let eIdx = 0; eIdx < endpointKeys.length; eIdx++) {
    const epKey = endpointKeys[eIdx];
    const epDef = httpConfig.endpoints[epKey];
    if (!epDef.enabled) continue;

    const targetUrl = `http://${host}:${port}${epDef.path}`;
    const bodyPayload = epDef.method === "POST" ? ECHO_REQUEST_BODY : null;

    logSection(epDef.name);
    logInfo(`Endpoint: ${epDef.method} ${targetUrl}`);
    logInfo(
      `Metodika: ${runsCount} samostatných běhů × ${durationSeconds} s s čerstvým restartem serveru před každým během (${httpConfig.connections} spojení, záznam od 1. sekundy po ${sampleIntervalSeconds} s se sekundovými histogramy pro EDA)`,
    );

    const rawResults = [];
    const scenarioStartPerf = performance.now();

    for (let i = 1; i <= runsCount; i++) {
      const runMeta = {
        endpointId: epDef.id,
        endpointKey: epKey,
        runIndex: i,
      };

      if (typeof runtimeTarget.beforeStartRun === "function") {
        await runtimeTarget.beforeStartRun(runMeta);
      }

      const launchSpec =
        typeof runtimeTarget.buildLaunchSpec === "function"
          ? runtimeTarget.buildLaunchSpec(runMeta)
          : { command: runtimeTarget.command, args: runtimeTarget.args };

      const { child, initialMetrics } = await startHttpServerProcess({
        runtimeKey: runtimeTarget.key,
        command: launchSpec.command,
        args: launchSpec.args,
        cwd: projectRoot,
        host,
        port,
      });

      if (!environment) {
        environment = initialMetrics.environment;
        logInfo(
          `Detekováno prostředí: ${runtimeTarget.label} ${environment.version} | CPU: ${environment.cpuModel} (${environment.cpuCores} jader) | RAM: ${environment.totalMemoryMB} MB`,
        );
      }

      try {
        // Snímání čisté výchozí RSS těsně před zahájením zátěže (čerstvý proces, 0 požadavků)
        const beforeMetrics = initialMetrics;

        const loadResult = await executeExternalLoadRun({
          loadTool,
          url: targetUrl,
          method: epDef.method,
          body: bodyPayload,
          connections: httpConfig.connections,
          durationSec: durationSeconds,
          sampleIntervalSec: sampleIntervalSeconds,
          pipelining: httpConfig.pipelining,
          projectRoot,
        });

        const elapsedSinceStartMs = performance.now() - scenarioStartPerf;

        // Snímání RSS těsně po skončení zátěže mimo měřené okno
        const afterMetrics = await fetchServerMetrics(host, port);

        const iterMetrics = computeHttpIterationMetrics({
          iterationIndex: i,
          serverPid: initialMetrics.pid,
          elapsedSinceStartMs,
          loadResult,
          rssBeforeBytes: beforeMetrics.rssBytes,
          rssAfterBytes: afterMetrics.rssBytes,
        });

        rawResults.push(iterMetrics);
        logHttpIteration(i, runsCount, iterMetrics);
      } finally {
        await stopHttpServerProcess(child);
        if (typeof runtimeTarget.afterStopRun === "function") {
          await runtimeTarget.afterStopRun(runMeta);
        }
        await waitForPortClosed(host, port);
      }
    }

    const summary = buildHttpScenarioSummary(epDef, rawResults, {
      ...httpConfig,
      runs: runsCount,
      durationSeconds,
      targetSteadyStateSeconds,
      sampleIntervalSeconds,
      trimInitialCount,
    });
    logHttpScenarioSummary(epDef.name, summary);

    allRawScenarios[epDef.id] = {
      scenarioId: epDef.id,
      name: epDef.name,
      warmupStrategy: "continuous-recorded-for-eda",
      serverLifecycle: "fresh-process-per-run",
      stabilizationPauseRemoved: true,
      config: summary.config,
      runs: runsCount,
      measuredIterations: runsCount,
      durationSeconds,
      targetSteadyStateSeconds,
      sampleIntervalSeconds,
      iterations: rawResults,
    };
    allSummaryScenarios[epDef.id] = summary;
  }

  if (!environment) {
    throw new Error(
      `Nebyl spuštěn žádný povolený HTTP endpoint pro prostředí ${runtimeTarget.label}.`,
    );
  }

  const benchmarkConfigSummary = {
    warmupStrategy: "continuous-recorded-for-eda",
    serverLifecycle: "fresh-process-per-run",
    stabilizationPauseRemoved: true,
    preliminarySummary: true,
    trimInitialCount,
    runs: runsCount,
    measuredIterations: runsCount,
    durationSeconds,
    durationSec: durationSeconds,
    targetSteadyStateSeconds,
    sampleIntervalSeconds,
    connections: httpConfig.connections,
    loadTool: loadTool.type,
    latencyHistogramSchema: LATENCY_HISTOGRAM_SCHEMA,
  };

  const { savedRawPath, savedSummaryPath } = await exportBenchmarkResults({
    resultsDir,
    category: "01-http",
    environment,
    benchmarkConfig: benchmarkConfigSummary,
    allRawScenarios,
    allSummaryScenarios,
    filePrefix: "http",
  });

  logSection(`HTTP BENCHMARK ${runtimeTarget.label.toUpperCase()} DOKONČEN`);
  logInfo(
    `Surová data s 1s časovou řadou (Běhy = ${runsCount} × ${durationSeconds}s) uložena do: ${savedRawPath}`,
  );
  logInfo(
    `Předběžné agregované statistiky (p50, IQR, p95, p99, Ø, σ) uloženy do: ${savedSummaryPath}`,
  );
}
