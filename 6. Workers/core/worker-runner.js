/**
 * Sdílený běhový orchestrátor a logger pro Kategorii 6: Paralelní zpracování (06-workers).
 *
 * Zajišťuje:
 * 1. Souvislou měřenou smyčku od 1. iterace do `totalIterations` (výchozí 45, cíl steady-state 30)
 *    bez zahazovaného warmupu a bez umělých stabilizačních pauz (hranice ustáleného stavu se určuje v EDA).
 * 2. Měření `performance.now()` a RSS paměti výhradně na hranicích iterací.
 * 3. Kontrolu platnosti per-iteration i globálního kontrolního součtu (`checksum`), včetně ověření,
 *    že Varianta B (Structured Clone) a Varianta C (SharedArrayBuffer) produkují bitově shodný výsledek.
 * 4. Export do `results/workers_raw_<runtime>.json` a `results/workers_summary_<runtime>.json`.
 */

import path from "node:path";
import { exportBenchmarkResults, loadConfig } from "./fs-helper.js";
import { getEnvironmentMetadata, getRssBytes } from "./runtime.js";
import {
  buildWorkerScenarioSummary,
  computeWorkerIterationMetrics,
  getBlackholeChecksum,
  resetBlackholeChecksum,
} from "./stats.js";
import {
  createMessagePassingScenario,
  createSharedMemoryScenario,
  createSpawnOverheadScenario,
} from "./worker-workloads.js";

/**
 * Vypíše formátovanou hlavičku do konzole.
 */
export function logSection(title) {
  const line = "═".repeat(72);
  console.log(`\n${line}`);
  console.log(`  ${title}`);
  console.log(`${line}`);
}

/**
 * Vypíše informační zprávu s časovým razítkem.
 */
export function logInfo(message) {
  const now = new Date().toISOString().slice(11, 23);
  console.log(`[${now}] ${message}`);
}

/**
 * Vypíše průběh jedné zaznamenané iterace Worker benchmarku.
 */
export function logWorkerIteration(current, total, metrics) {
  const indexStr = `${String(current).padStart(2, " ")}/${String(total).padStart(2, " ")}`;
  const hexChecksum =
    metrics.checksumHex ??
    `0x${(metrics.checksum >>> 0).toString(16).padStart(8, "0")}`;
  const mbpsPart =
    metrics.bytesProcessed > 0
      ? ` | Tok: ${metrics.throughputMBps.toFixed(1).padStart(7, " ")} MB/s`
      : "";

  console.log(
    `  [ITERACE ${indexStr}] ` +
      `t=${metrics.elapsedSinceStartMs.toFixed(0).padStart(6, " ")} ms | ` +
      `Doba: ${metrics.durationMs.toFixed(2).padStart(7, " ")} ms | ` +
      `Výkon: ${metrics.opsPerSec.toFixed(2).padStart(7, " ")} op/s` +
      `${mbpsPart} | ` +
      `Checksum: ${hexChecksum} | ` +
      `RSS po: ${metrics.rssAfterMB.toFixed(1)} MB`,
  );
}

/**
 * Vypíše přehlednou souhrnnou tabulku předběžných statistik pro daný Worker scénář.
 */
export function logWorkerScenarioSummary(scenarioTitle, summary) {
  const hexChecksum =
    summary.checksumHex ??
    `0x${(summary.checksum >>> 0).toString(16).padStart(8, "0")}`;
  console.log(
    `\n  Předběžné souhrnné výsledky (souvislý záznam pro EDA) – ${scenarioTitle} (Celkem = ${summary.totalIterations}, Cíl steady-state = ${summary.targetSteadyStateIterations}, Checksum = ${hexChecksum}):`,
  );
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );

  const formatRow = (label, stats, unit) =>
    `  ${label.padEnd(20, " ")} | ` +
    `p50: ${String(stats.p50.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `IQR: ${String(stats.iqr.toFixed(2)).padStart(7, " ")} ${unit} | ` +
    `p95: ${String(stats.p95.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `p99: ${String(stats.p99.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `Ø: ${String(stats.mean.toFixed(2)).padStart(8, " ")} ± ${String(stats.stdDev.toFixed(2)).padStart(6, " ")} ${unit}`;

  console.log(formatRow("Doba iterace", summary.metrics.durationMs, "ms  "));
  console.log(formatRow("Operace za sekundu", summary.metrics.opsPerSec, "op/s"));
  if (summary.config.totalBytes > 0) {
    console.log(
      formatRow("Datová propustnost", summary.metrics.throughputMBps, "MB/s"),
    );
  }
  console.log(formatRow("Paměť RSS (po)", summary.metrics.rssAfterMB, "MB  "));
  console.log(formatRow("Paměť RSS (špička)", summary.metrics.rssPeakMB, "MB  "));
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );
}

/**
 * Spustí životní cyklus jednoho Worker scénáře v jedné souvislé smyčce od 1. iterace
 * bez zahazovaného warmupu a bez umělé stabilizační pauzy.
 */
export async function executeWorkerScenario(
  scenario,
  totalIterations,
  workerCount,
  { targetSteadyStateIterations = 30, trimInitialCount = 0 } = {},
) {
  logSection(scenario.name);
  logInfo(`Popis: ${scenario.description}`);
  logInfo(
    `Metodika (souvislý záznam pro EDA): Celkem iterací = ${totalIterations} (cíl steady-state: N = ${targetSteadyStateIterations}) | Vlákna: W = ${workerCount}`,
  );

  await scenario.setup();

  try {
    const rawResults = [];
    let scenarioChecksum = 0;
    const scenarioStartPerf = performance.now();

    for (let i = 1; i <= totalIterations; i++) {
      // Mutace vstupu striktně mimo měřený čas performance.now()
      scenario.prepareIteration(i);

      const rssBeforeBytes = getRssBytes();
      const t0 = performance.now();
      const res = await scenario.runIteration(i);
      const t1 = performance.now();
      const elapsedSinceStartMs = t1 - scenarioStartPerf;
      const rssAfterBytes = getRssBytes();

      if (!Number.isInteger(res.checksum) || res.checksum === 0) {
        throw new Error(
          `Neplatný kontrolní součet (checksum=${res.checksum}) ve scénáři "${scenario.id}" (iterace ${i}).`,
        );
      }

      scenarioChecksum = (Math.imul(scenarioChecksum, 31) + res.checksum) | 0;
      if (scenarioChecksum === 0) {
        scenarioChecksum = res.checksum;
      }

      const metrics = computeWorkerIterationMetrics({
        iterationIndex: i,
        elapsedSinceStartMs,
        durationMs: t1 - t0,
        workerCount,
        bytesProcessed: res.bytesProcessed,
        checksum: res.checksum,
        rssBeforeBytes,
        rssAfterBytes,
      });

      rawResults.push(metrics);
      logWorkerIteration(i, totalIterations, metrics);
    }

    const summary = buildWorkerScenarioSummary(scenario, rawResults, {
      targetSteadyStateIterations,
      trimInitialCount,
      scenarioChecksum,
    });
    logWorkerScenarioSummary(scenario.name, summary);

    return {
      scenarioChecksum,
      raw: {
        scenarioId: scenario.id,
        name: scenario.name,
        warmupStrategy: "continuous-recorded-for-eda",
        stabilizationPauseRemoved: true,
        config: scenario.config,
        totalIterations,
        targetSteadyStateIterations,
        checksum: scenarioChecksum,
        checksumHex: `0x${(scenarioChecksum >>> 0).toString(16).padStart(8, "0")}`,
        iterations: rawResults,
      },
      summary,
    };
  } finally {
    await scenario.cleanup();
  }
}

/**
 * Hlavní běhový orchestrátor pro kategorii 06-workers (Node.js, Deno, Bun).
 */
export async function runWorkersBenchmarkSuite({
  projectRoot = process.cwd(),
  adapter,
  driverLabel,
}) {
  const config = await loadConfig(projectRoot);
  const environment = getEnvironmentMetadata();
  const resultsDir = path.resolve(projectRoot, config.resultsDir);
  const workerCount = config.benchmark.workerCount ?? 4;

  const totalIterations =
    config.benchmark.totalIterations ??
    config.benchmark.measuredIterations ??
    45;
  const targetSteadyStateIterations =
    config.benchmark.targetSteadyStateIterations ?? 30;
  const trimInitialCount = config.benchmark.trimInitialCount ?? 0;

  logSection(
    `BENCHMARK KATEGORIE 6: PARALELNÍ ZPRACOVÁNÍ (${environment.runtime.toUpperCase()} ${environment.version})`,
  );
  logInfo(
    `Platforma: ${environment.platform} (${environment.arch}) | CPU: ${environment.cpuModel} (${environment.cpuCores} jader) | RAM: ${environment.totalMemoryMB} MB`,
  );
  logInfo(
    `Worker API: ${driverLabel} | Vlákna: W = ${workerCount} | Souvislé měření pro EDA: Celkem = ${totalIterations}, Cíl steady-state = ${targetSteadyStateIterations}`,
  );

  resetBlackholeChecksum(0x20260601);

  const scenarios = [];
  if (config.scenarios.spawnOverhead?.enabled) {
    scenarios.push(
      createSpawnOverheadScenario({
        workerCount,
        adapter,
        driverLabel,
      }),
    );
  }
  if (config.scenarios.messagePassing?.enabled) {
    scenarios.push(
      createMessagePassingScenario({
        workerCount,
        totalBytes: config.scenarios.messagePassing.totalBytes,
        computeRounds: config.scenarios.messagePassing.computeRounds,
        adapter,
        driverLabel,
      }),
    );
  }
  if (config.scenarios.sharedMemory?.enabled) {
    scenarios.push(
      createSharedMemoryScenario({
        workerCount,
        totalBytes: config.scenarios.sharedMemory.totalBytes,
        computeRounds: config.scenarios.sharedMemory.computeRounds,
        adapter,
        driverLabel,
      }),
    );
  }

  const allRawScenarios = {};
  const allSummaryScenarios = {};
  let globalChecksum = 0;

  for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
    const scenario = scenarios[sIdx];
    const { raw, summary, scenarioChecksum } = await executeWorkerScenario(
      scenario,
      totalIterations,
      workerCount,
      {
        targetSteadyStateIterations,
        trimInitialCount,
      },
    );

    allRawScenarios[scenario.id] = raw;
    allSummaryScenarios[scenario.id] = summary;
    globalChecksum = (Math.imul(globalChecksum, 31) + scenarioChecksum) | 0;
  }

  // Ověření, že Varianta B (Structured Clone) a Varianta C (SharedArrayBuffer) vrátily shodný checksum
  if (
    allSummaryScenarios["workers-message-passing"] &&
    allSummaryScenarios["workers-shared-memory"]
  ) {
    const chkB = allSummaryScenarios["workers-message-passing"].checksum;
    const chkC = allSummaryScenarios["workers-shared-memory"].checksum;
    if (chkB !== chkC) {
      throw new Error(
        `Neshoda kontrolního součtu mezi Variantou B (${chkB}) a Variantou C (${chkC})!`,
      );
    }
  }

  const blackholeState = getBlackholeChecksum();
  if (globalChecksum === 0 || blackholeState === 0) {
    throw new Error("Invalid checksum: globální kontrolní součet je 0.");
  }

  const globalChecksumMeta = {
    value: globalChecksum,
    hex: `0x${(globalChecksum >>> 0).toString(16).padStart(8, "0")}`,
    blackholeAccumulator: blackholeState,
  };

  const benchmarkConfigExport = {
    warmupStrategy: "continuous-recorded-for-eda",
    totalIterations,
    measuredIterations: totalIterations,
    targetSteadyStateIterations,
    trimInitialCount,
    stabilizationPauseRemoved: true,
    preliminarySummary: true,
    workerCount,
    driver: driverLabel,
  };

  const { savedRawPath, savedSummaryPath } = await exportBenchmarkResults({
    resultsDir,
    category: config.category,
    environment,
    benchmarkConfig: benchmarkConfigExport,
    globalChecksum: globalChecksumMeta,
    allRawScenarios,
    allSummaryScenarios,
    filePrefix: "workers",
  });

  logSection(`WORKER BENCHMARK ${environment.runtime.toUpperCase()} DOKONČEN`);
  logInfo(
    `Globální kontrolní součet (Checksum): ${globalChecksumMeta.hex} (${globalChecksumMeta.value})`,
  );
  logInfo(
    `Surová data všech ${totalIterations} iterací uložena do: ${savedRawPath}`,
  );
  logInfo(
    `Předběžné agregované statistiky (p50, IQR, p95, p99, Ø, σ) uloženy do: ${savedSummaryPath}`,
  );
}
