/**
 * Sdílený běhový orchestrátor a logger pro Kategorii 3: CPU-náročné úlohy (03-cpu).
 *
 * Zajišťuje:
 * 1. Souvislou měřenou smyčku od 1. iterace do `totalIterations` (výchozí 80, cíl steady-state 30)
 *    jako jednu deterministickou posloupnost bez zahazovaného warmupu, bez meziresetu dat
 *    a bez umělých stabilizačních pauz (hranice ustáleného stavu se určuje zpětně v EDA).
 * 2. Eliminaci Observer Effectu: mutace vstupu (`prepareIteration(i)`) i čtení RSS paměti
 *    probíhají striktně mimo měřené časové okno `performance.now()`.
 * 3. Kontrolní součet (`checksum`) pro každou jednotlivou iteraci `i` (shodný pro dané `i`
 *    napříč Node.js, Deno i Bun i po libovolném oříznutí náběhu v EDA) + globální akumulátor proti DCE.
 */

import path from "node:path";
import {
  createCryptoHashScenario,
  createJsonTransformScenario,
  createMatrixMultiplyScenario,
} from "./cpu-workloads.js";
import { exportBenchmarkResults, loadConfig } from "./fs-helper.js";
import { getEnvironmentMetadata, getRssBytes } from "./runtime.js";
import {
  buildCpuScenarioSummary,
  computeCpuIterationMetrics,
  getBlackholeChecksum,
  resetBlackholeChecksum,
} from "./stats.js";

/**
 * Vypíše formátovanou hlavičku sekce do konzole.
 *
 * @param {string} title
 */
export function logSection(title) {
  const line = "═".repeat(72);
  console.log(`\n${line}`);
  console.log(`  ${title}`);
  console.log(`${line}`);
}

/**
 * Vypíše informační zprávu s časovým razítkem.
 *
 * @param {string} message
 */
export function logInfo(message) {
  const now = new Date().toISOString().slice(11, 23);
  console.log(`[${now}] ${message}`);
}

/**
 * Vypíše průběh jedné zaznamenané iterace.
 */
export function logCpuIteration(current, total, metrics) {
  const indexStr = `${String(current).padStart(2, " ")}/${String(total).padStart(2, " ")}`;
  const hexChecksum =
    metrics.checksumHex ??
    `0x${(metrics.checksum >>> 0).toString(16).padStart(8, "0")}`;
  console.log(
    `  [ITERACE ${indexStr}] ` +
      `t=${metrics.elapsedSinceStartMs.toFixed(0).padStart(6, " ")} ms | ` +
      `Doba: ${metrics.durationMs.toFixed(2).padStart(8, " ")} ms | ` +
      `Výkon: ${metrics.opsPerSec.toFixed(2).padStart(7, " ")} op/s | ` +
      `Checksum: ${hexChecksum} | ` +
      `RSS po: ${metrics.rssAfterMB.toFixed(1)} MB`,
  );
}

/**
 * Vypíše přehlednou souhrnnou tabulku předběžných statistik pro daný CPU scénář do konzole.
 */
export function logCpuScenarioSummary(scenarioTitle, summary) {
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

  console.log(formatRow("Doba výpočtu", summary.metrics.durationMs, "ms  "));
  console.log(formatRow("Operace za sekundu", summary.metrics.opsPerSec, "op/s"));
  console.log(formatRow("Paměť RSS (po)", summary.metrics.rssAfterMB, "MB  "));
  console.log(formatRow("Paměť RSS (špička)", summary.metrics.rssPeakMB, "MB  "));
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );
}

/**
 * Spustí kompletní životní cyklus jednoho CPU scénáře v jedné souvislé deterministické posloupnosti
 * od iterace `1` do `totalIterations` bez zahazovaného warmupu a bez stabilizační pauzy.
 */
export async function executeCpuScenario(
  scenario,
  totalIterations,
  { targetSteadyStateIterations = 30, trimInitialCount = 0 } = {},
) {
  logSection(scenario.name);
  logInfo(`Popis: ${scenario.description}`);
  logInfo(
    `Metodika (souvislý záznam pro EDA): Celkem iterací = ${totalIterations} (cíl steady-state: N = ${targetSteadyStateIterations})`,
  );

  await scenario.setup();

  const rawResults = [];
  let scenarioChecksum = 0;
  const scenarioStartPerf = performance.now();

  for (let i = 1; i <= totalIterations; i++) {
    // Deterministická mutace vstupu podle indexu `i` striktně mimo měřený čas performance.now()
    scenario.prepareIteration(i);

    const rssBeforeBytes = getRssBytes();
    const t0 = performance.now();
    const iterChecksum = await scenario.runIteration(i);
    const t1 = performance.now();
    const elapsedSinceStartMs = t1 - scenarioStartPerf;
    const rssAfterBytes = getRssBytes();

    if (!Number.isInteger(iterChecksum) || iterChecksum === 0) {
      throw new Error(
        `Neplatný kontrolní součet (checksum=${iterChecksum}) ve scénáři "${scenario.id}" (iterace ${i}).`,
      );
    }

    scenarioChecksum = (Math.imul(scenarioChecksum, 31) + iterChecksum) | 0;
    if (scenarioChecksum === 0) {
      scenarioChecksum = iterChecksum;
    }

    const metrics = computeCpuIterationMetrics({
      iterationIndex: i,
      elapsedSinceStartMs,
      durationMs: t1 - t0,
      checksum: iterChecksum,
      rssBeforeBytes,
      rssAfterBytes,
    });

    rawResults.push(metrics);
    logCpuIteration(i, totalIterations, metrics);
  }

  if (scenarioChecksum === 0) {
    throw new Error(
      `Invalid checksum: výsledný kontrolní součet scénáře ${scenario.id} je 0.`,
    );
  }

  const summary = buildCpuScenarioSummary(scenario, rawResults, {
    targetSteadyStateIterations,
    trimInitialCount,
    scenarioChecksum,
  });
  logCpuScenarioSummary(scenario.name, summary);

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
}

/**
 * Hlavní běhový orchestrátor pro kategorii 03-cpu (Node.js, Deno, Bun).
 */
export async function runCpuBenchmarkSuite({
  projectRoot = process.cwd(),
} = {}) {
  const config = await loadConfig(projectRoot);
  const environment = getEnvironmentMetadata();
  const resultsDir = path.resolve(projectRoot, config.resultsDir);

  const totalIterations =
    config.benchmark.totalIterations ??
    config.benchmark.measuredIterations ??
    80;
  const targetSteadyStateIterations =
    config.benchmark.targetSteadyStateIterations ?? 30;
  const trimInitialCount = config.benchmark.trimInitialCount ?? 0;

  logSection(
    `BENCHMARK KATEGORIE 3: CPU-NÁROČNÉ ÚLOHY (${environment.runtime.toUpperCase()} ${environment.version})`,
  );
  logInfo(
    `Platforma: ${environment.platform} (${environment.arch}) | CPU: ${environment.cpuModel} (${environment.cpuCores} jader) | RAM: ${environment.totalMemoryMB} MB`,
  );
  logInfo(
    `Konfigurace (souvislé měření pro EDA): Celkem iterací = ${totalIterations}, Cíl steady-state = ${targetSteadyStateIterations}`,
  );

  resetBlackholeChecksum(0x20260301);

  const scenarios = [];
  if (config.scenarios.cryptoHash?.enabled) {
    scenarios.push(createCryptoHashScenario(config.scenarios.cryptoHash));
  }
  if (config.scenarios.jsonTransform?.enabled) {
    scenarios.push(createJsonTransformScenario(config.scenarios.jsonTransform));
  }
  if (config.scenarios.matrixMultiply?.enabled) {
    scenarios.push(
      createMatrixMultiplyScenario(config.scenarios.matrixMultiply),
    );
  }

  const allRawScenarios = {};
  const allSummaryScenarios = {};
  let globalChecksum = 0;

  for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
    const scenario = scenarios[sIdx];
    const { raw, summary, scenarioChecksum } = await executeCpuScenario(
      scenario,
      totalIterations,
      {
        targetSteadyStateIterations,
        trimInitialCount,
      },
    );

    allRawScenarios[scenario.id] = raw;
    allSummaryScenarios[scenario.id] = summary;
    globalChecksum = (Math.imul(globalChecksum, 31) + scenarioChecksum) | 0;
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
  };

  const { savedRawPath, savedSummaryPath } = await exportBenchmarkResults({
    resultsDir,
    category: config.category,
    environment,
    benchmarkConfig: benchmarkConfigExport,
    globalChecksum: globalChecksumMeta,
    allRawScenarios,
    allSummaryScenarios,
    filePrefix: "cpu",
  });

  logSection(`CPU BENCHMARK ${environment.runtime.toUpperCase()} DOKONČEN`);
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
