/**
 * Sdílený běhový orchestrátor a logger pro Kategorii 4: Databázové operace (04-database).
 *
 * Zajišťuje:
 * 1. Souvislou měřenou smyčku od 1. iterace do `totalIterations` (výchozí 45, cíl steady-state 30)
 *    bez zahazovaného warmupu a bez umělé stabilizační pauzy (hranice ustáleného stavu se určuje v EDA).
 * 2. V každé iteraci práci s fyzickým souborem `.sqlite` v adresáři `temp/` (v režimu WAL) a po skončení
 *    jeho smazání (`.sqlite`, `-wal`, `-shm`) včetně zachované klidové prodlevy `cleanupCooldownMs` (20 ms).
 * 3. Striktní oddělení měřeného času `performance.now()` a čtení RSS paměti od přípravy a úklidu DB souborů.
 * 4. Kontrolu platnosti per-iteration i globálního kontrolního součtu (`checksum`) a export do
 *    `results/database_raw_<runtime>.json` a `results/database_summary_<runtime>.json`.
 */

import path from "node:path";
import {
  createBatchInsertScenarioTemplate,
  createComplexSelectScenarioTemplate,
} from "./db-workloads.js";
import {
  ensureCleanDir,
  exportBenchmarkResults,
  loadConfig,
} from "./fs-helper.js";
import { getEnvironmentMetadata, getRssBytes } from "./runtime.js";
import {
  buildDbScenarioSummary,
  computeDbIterationMetrics,
  getBlackholeChecksum,
  resetBlackholeChecksum,
} from "./stats.js";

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
 * Vypíše průběh jedné zaznamenané iterace databázového benchmarku.
 */
export function logDbIteration(current, total, metrics) {
  const indexStr = `${String(current).padStart(2, " ")}/${String(total).padStart(2, " ")}`;
  const hexChecksum =
    metrics.checksumHex ??
    `0x${(metrics.checksum >>> 0).toString(16).padStart(8, "0")}`;
  console.log(
    `  [ITERACE ${indexStr}] ` +
      `t=${metrics.elapsedSinceStartMs.toFixed(0).padStart(6, " ")} ms | ` +
      `Doba: ${metrics.durationMs.toFixed(2).padStart(7, " ")} ms | ` +
      `Ops: ${metrics.opsPerSec.toFixed(1).padStart(8, " ")} op/s | ` +
      `Řádky: ${metrics.rowsPerSec.toFixed(0).padStart(9, " ")} ř/s | ` +
      `Checksum: ${hexChecksum} | ` +
      `RSS po: ${metrics.rssAfterMB.toFixed(1)} MB`,
  );
}

/**
 * Vypíše přehlednou souhrnnou tabulku předběžných statistik pro daný databázový scénář.
 */
export function logDbScenarioSummary(scenarioTitle, summary) {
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
    `IQR: ${String(stats.iqr.toFixed(2)).padStart(8, " ")} ${unit} | ` +
    `p95: ${String(stats.p95.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `p99: ${String(stats.p99.toFixed(2)).padStart(9, " ")} ${unit} | ` +
    `Ø: ${String(stats.mean.toFixed(2)).padStart(9, " ")} ± ${String(stats.stdDev.toFixed(2)).padStart(7, " ")} ${unit}`;

  console.log(formatRow("Doba operace", summary.metrics.durationMs, "ms  "));
  console.log(formatRow("Operace / dotazy", summary.metrics.opsPerSec, "op/s"));
  console.log(formatRow("Zpracované řádky", summary.metrics.rowsPerSec, "ř/s "));
  console.log(formatRow("Paměť RSS (po)", summary.metrics.rssAfterMB, "MB  "));
  console.log(formatRow("Paměť RSS (špička)", summary.metrics.rssPeakMB, "MB  "));
  console.log(
    "  ──────────────────────────────────────────────────────────────────────",
  );
}

/**
 * Spustí životní cyklus jednoho databázového scénáře v jedné souvislé smyčce od 1. iterace
 * bez zahazovaného warmupu a bez umělé stabilizační pauzy (se zachováním cleanupCooldownMs).
 */
export async function executeDbScenario(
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
      // Příprava databázového souboru v temp/ a dat mimo měřený čas
      await scenario.prepareIteration(i);

      const rssBeforeBytes = getRssBytes();
      const t0 = performance.now();
      const runResult = scenario.runIteration(i);
      const t1 = performance.now();
      const elapsedSinceStartMs = t1 - scenarioStartPerf;
      const rssAfterBytes = getRssBytes();

      // Verifikace, uzavření a smazání .sqlite + -wal + -shm souborů (+ cleanupCooldownMs) mimo měřený čas
      const iterChecksum = await scenario.finishIteration(i, runResult);

      if (!Number.isInteger(iterChecksum) || iterChecksum === 0) {
        throw new Error(
          `Neplatný kontrolní součet (checksum=${iterChecksum}) ve scénáři "${scenario.id}" (iterace ${i}).`,
        );
      }

      scenarioChecksum = (Math.imul(scenarioChecksum, 31) + iterChecksum) | 0;
      if (scenarioChecksum === 0) {
        scenarioChecksum = iterChecksum;
      }

      const metrics = computeDbIterationMetrics({
        iterationIndex: i,
        elapsedSinceStartMs,
        durationMs: t1 - t0,
        operationsCount: runResult.operationsCount,
        rowsProcessed: runResult.rowsProcessed,
        checksum: iterChecksum,
        rssBeforeBytes,
        rssAfterBytes,
      });

      rawResults.push(metrics);
      logDbIteration(i, totalIterations, metrics);
    }

    const summary = buildDbScenarioSummary(scenario, rawResults, {
      targetSteadyStateIterations,
      trimInitialCount,
      scenarioChecksum,
    });
    logDbScenarioSummary(scenario.name, summary);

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
 * Hlavní běhový orchestrátor pro kategorii 04-database (Node.js, Deno, Bun).
 */
export async function runDatabaseBenchmarkSuite({
  projectRoot = process.cwd(),
  openDatabase,
  driverName,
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
  const cleanupCooldownMs = config.benchmark.cleanupCooldownMs ?? 20;

  logSection(
    `BENCHMARK KATEGORIE 4: DATABÁZOVÉ OPERACE (${environment.runtime.toUpperCase()} ${environment.version})`,
  );
  logInfo(
    `Platforma: ${environment.platform} (${environment.arch}) | CPU: ${environment.cpuModel} (${environment.cpuCores} jader) | RAM: ${environment.totalMemoryMB} MB`,
  );
  logInfo(
    `Ovladač SQLite: ${driverName} | Souvislé měření pro EDA: Celkem = ${totalIterations}, Cíl steady-state = ${targetSteadyStateIterations}, Cleanup cooldown = ${cleanupCooldownMs} ms`,
  );

  await ensureCleanDir(tempDir);
  resetBlackholeChecksum(0x20260401);

  const scenarios = [];
  if (config.scenarios.batchInsert?.enabled) {
    scenarios.push(
      createBatchInsertScenarioTemplate({
        tempDir,
        cleanupCooldownMs,
        ...config.scenarios.batchInsert,
        openDatabase,
        driverName,
      }),
    );
  }
  if (config.scenarios.complexSelect?.enabled) {
    scenarios.push(
      createComplexSelectScenarioTemplate({
        tempDir,
        cleanupCooldownMs,
        ...config.scenarios.complexSelect,
        openDatabase,
        driverName,
      }),
    );
  }

  const allRawScenarios = {};
  const allSummaryScenarios = {};
  let globalChecksum = 0;

  try {
    for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
      const scenario = scenarios[sIdx];
      const { raw, summary, scenarioChecksum } = await executeDbScenario(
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
    cleanupCooldownMs,
    driver: driverName,
  };

  const { savedRawPath, savedSummaryPath } = await exportBenchmarkResults({
    resultsDir,
    category: config.category,
    environment,
    benchmarkConfig: benchmarkConfigExport,
    globalChecksum: globalChecksumMeta,
    allRawScenarios,
    allSummaryScenarios,
    filePrefix: "database",
  });

  logSection(`DATABÁZOVÝ BENCHMARK ${environment.runtime.toUpperCase()} DOKONČEN`);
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
