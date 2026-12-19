import path from "node:path";
import { getEnvironmentMetadata } from "./runtime.js";
import {
  buildScenarioSummary,
  getBlackholeChecksum,
  resetBlackholeChecksum,
} from "./stats.js";
import {
  ensureCleanDir,
  exportBenchmarkResults,
  loadConfig,
  saveJsonResult,
} from "./fs-helper.js";

/**
 * Vypíše formátovanou hlavičku do konzole.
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
 * Vypíše průběh jedné zaznamenané iterace v souvislé měřené smyčce.
 *
 * @param {number} current
 * @param {number} total
 * @param {object} metrics
 */
export function logIteration(current, total, metrics) {
  const indexStr = `${String(current).padStart(2, " ")}/${String(total).padStart(2, " ")}`;
  const hexChecksum =
    metrics.checksumHex ??
    `0x${(metrics.checksum >>> 0).toString(16).padStart(8, "0")}`;
  console.log(
    `  [ITERACE ${indexStr}] ` +
      `t=${metrics.elapsedSinceStartMs.toFixed(0).padStart(6, " ")} ms | ` +
      `Zápis: ${metrics.writeMs.toFixed(2).padStart(7, " ")} ms (${metrics.writeThroughputMBps.toFixed(1).padStart(7, " ")} MB/s) | ` +
      `Čtení: ${metrics.readMs.toFixed(2).padStart(7, " ")} ms (${metrics.readThroughputMBps.toFixed(1).padStart(7, " ")} MB/s) | ` +
      `Checksum: ${hexChecksum} | ` +
      `RSS po: ${metrics.rssAfterMB.toFixed(1)} MB`,
  );
}

/**
 * Vypíše přehlednou souhrnnou tabulku předběžných statistik pro daný scénář do konzole.
 *
 * @param {string} scenarioTitle
 * @param {object} summary
 */
export function logScenarioSummary(scenarioTitle, summary) {
  const hexChecksum =
    summary.checksumHex ??
    `0x${((summary.checksum ?? 0) >>> 0).toString(16).padStart(8, "0")}`;
  console.log(
    `\n  Předběžné souhrnné výsledky (souvislý záznam pro EDA) – ${scenarioTitle} (Celkem = ${summary.totalIterations}, Cíl steady-state = ${summary.targetSteadyStateIterations}, Checksum = ${hexChecksum}):`,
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

  console.log(formatRow("Doba zápisu", summary.metrics.writeMs, "ms  "));
  console.log(formatRow("Doba čtení", summary.metrics.readMs, "ms  "));
  console.log(formatRow("Doba celkem", summary.metrics.totalMs, "ms  "));
  console.log(
    formatRow(
      "Propustnost zápisu",
      summary.metrics.writeThroughputMBps,
      "MB/s",
    ),
  );
  console.log(
    formatRow("Propustnost čtení", summary.metrics.readThroughputMBps, "MB/s"),
  );
  console.log(
    formatRow(
      "Propustnost celkem",
      summary.metrics.totalThroughputMBps,
      "MB/s",
    ),
  );
  console.log(
    formatRow("Operace za sekundu", summary.metrics.totalOpsPerSec, "op/s"),
  );
  console.log(formatRow("Paměť RSS (po)", summary.metrics.rssAfterMB, "MB  "));
  console.log(
    formatRow("Paměť RSS (špička)", summary.metrics.rssPeakMB, "MB  "),
  );
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );
}

/**
 * Spustí kompletní životní cyklus jednoho scénáře v jedné souvislé smyčce od 1. iterace
 * bez zahazovaného warmupu a bez umělé stabilizační pauzy (se zachováním cleanupCooldownMs).
 */
export async function executeScenario(
  scenario,
  totalIterations,
  { targetSteadyStateIterations = 30, trimInitialCount = 0 } = {},
) {
  logSection(scenario.name);
  logInfo(`Popis: ${scenario.description}`);
  logInfo(
    `Metodika (souvislý záznam pro EDA): Celkem iterací = ${totalIterations} (cíl steady-state: N = ${targetSteadyStateIterations}, cleanupCooldownMs = ${scenario.config.cleanupCooldownMs} ms)`,
  );

  await scenario.setup();

  try {
    const rawResults = [];
    let scenarioChecksum = 0;
    const scenarioStartPerf = performance.now();

    for (let i = 1; i <= totalIterations; i++) {
      const metrics = await scenario.runIteration(i, scenarioStartPerf);
      if (!Number.isInteger(metrics.checksum) || metrics.checksum === 0) {
        throw new Error(
          `Neplatný kontrolní součet (checksum=${metrics.checksum}) ve scénáři "${scenario.id}" (iterace ${i}).`,
        );
      }
      scenarioChecksum =
        (Math.imul(scenarioChecksum, 31) + metrics.checksum) | 0;
      if (scenarioChecksum === 0) {
        scenarioChecksum = metrics.checksum;
      }
      rawResults.push(metrics);
      logIteration(i, totalIterations, metrics);
    }

    const summary = buildScenarioSummary(scenario, rawResults, {
      targetSteadyStateIterations,
      trimInitialCount,
      scenarioChecksum,
    });
    logScenarioSummary(scenario.name, summary);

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
 * Sdílený hlavní běhový orchestrátor pro kategorii 02-file-io (Node.js, Deno, Bun).
 */
export async function runFileIoBenchmarkSuite({
  projectRoot = process.cwd(),
  createLargeFileScenario,
  createSmallFilesScenario,
}) {
  const config = await loadConfig(projectRoot);
  const environment = getEnvironmentMetadata();
  const tempDir = path.resolve(projectRoot, config.tempDir);
  const resultsDir = path.resolve(projectRoot, config.resultsDir);

  const totalIterations =
    config.benchmark.totalIterations ??
    config.benchmark.measuredIterations ??
    45;
  const targetSteadyStateIterations =
    config.benchmark.targetSteadyStateIterations ?? 30;
  const trimInitialCount = config.benchmark.trimInitialCount ?? 0;
  const largeCleanupMs = config.benchmark.cleanupCooldownMs?.largeFile ?? 20;
  const smallCleanupMs = config.benchmark.cleanupCooldownMs?.smallFiles ?? 50;

  logSection(
    `BENCHMARK KATEGORIE 2: SOUBOROVÉ I/O OPERACE (${environment.runtime.toUpperCase()} ${environment.version})`,
  );
  logInfo(
    `Platforma: ${environment.platform} (${environment.arch}) | CPU: ${environment.cpuModel} (${environment.cpuCores} jader) | RAM: ${environment.totalMemoryMB} MB`,
  );
  logInfo(
    `Konfigurace (souvislé měření pro EDA): Celkem iterací = ${totalIterations}, Cíl steady-state = ${targetSteadyStateIterations}, Cleanup cooldown = ${largeCleanupMs}/${smallCleanupMs} ms`,
  );

  await ensureCleanDir(tempDir);
  resetBlackholeChecksum(0x20260201);

  const scenarios = [];
  if (config.scenarios.largeFile?.enabled) {
    scenarios.push(
      createLargeFileScenario({
        tempDir,
        cleanupCooldownMs: largeCleanupMs,
        ...config.scenarios.largeFile,
      }),
    );
  }
  if (config.scenarios.smallFiles?.enabled) {
    scenarios.push(
      createSmallFilesScenario({
        tempDir,
        cleanupCooldownMs: smallCleanupMs,
        ...config.scenarios.smallFiles,
      }),
    );
  }

  const allRawScenarios = {};
  const allSummaryScenarios = {};
  let globalChecksum = 0;

  try {
    for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
      const scenario = scenarios[sIdx];
      const { raw, summary, scenarioChecksum } = await executeScenario(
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
  } finally {
    await ensureCleanDir(tempDir);
  }

  const blackholeState = getBlackholeChecksum();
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
    cleanupCooldownMs: {
      largeFile: largeCleanupMs,
      smallFiles: smallCleanupMs,
    },
  };

  const { savedRawPath, savedSummaryPath } = await exportBenchmarkResults({
    resultsDir,
    category: config.category,
    environment,
    benchmarkConfig: benchmarkConfigExport,
    globalChecksum: globalChecksumMeta,
    allRawScenarios,
    allSummaryScenarios,
  });

  logSection(`BENCHMARK ${environment.runtime.toUpperCase()} DOKONČEN`);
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

export { saveJsonResult, exportBenchmarkResults };
