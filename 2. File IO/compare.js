/**
 * Porovnávací a agregační skript pro Kategorii 2: Souborové I/O operace.
 *
 * Načte souhrnné výsledky (file_io_summary_node.json, file_io_summary_deno.json, file_io_summary_bun.json)
 * ze složky results/, vykreslí přehlednou srovnávací tabulku do konzole (p50, p95, p99, MB/s, op/s, max RSS)
 * a uloží sjednocený výstup do results/file_io_comparison.json.
 *
 * Spuštění:
 *   node compare.js
 *   npm run compare
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { saveJsonResult } from "./core/fs-helper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const RUNTIMES = [
  {
    key: "node",
    label: "Node.js",
    file: "file_io_summary_node.json",
    rawFile: "file_io_raw_node.json",
  },
  {
    key: "deno",
    label: "Deno",
    file: "file_io_summary_deno.json",
    rawFile: "file_io_raw_deno.json",
  },
  {
    key: "bun",
    label: "Bun",
    file: "file_io_summary_bun.json",
    rawFile: "file_io_raw_bun.json",
  },
];

async function loadSummaryIfExists(resultsDir, fileName) {
  const fullPath = path.join(resultsDir, fileName);
  try {
    const raw = await readFile(fullPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function padLeft(str, len) {
  return String(str).padStart(len, " ");
}

function padRight(str, len) {
  return String(str).padEnd(len, " ");
}

function formatNum(val, decimals = 2) {
  if (typeof val !== "number" || Number.isNaN(val)) return "N/A";
  return val.toFixed(decimals);
}

/**
 * Zkontroluje, zda všechna načtená prostředí běžela se stejnou konfigurací
 * (celkový počet zaznamenaných iterací, případný offset trimInitialCount a parametry scénářů)
 * a ověří bitovou shodu globálních i per-iteration kontrolních součtů (`checksum`).
 */
function validateMethodologyAndChecksums(loadedRuntimes) {
  if (loadedRuntimes.length < 2) {
    return { allChecksumsMatch: true, perIterationChecksumsMatch: true };
  }

  const warnings = [];
  const checksumMismatches = [];
  const base = loadedRuntimes[0];
  const baseN =
    base.data?.benchmarkConfig?.totalIterations ??
    base.data?.benchmarkConfig?.measuredIterations;
  const baseTrim = base.data?.benchmarkConfig?.trimInitialCount ?? 0;
  const basePlatform = base.data?.environment?.platform;
  const baseArch = base.data?.environment?.arch;

  for (const rt of loadedRuntimes.slice(1)) {
    const rtN =
      rt.data?.benchmarkConfig?.totalIterations ??
      rt.data?.benchmarkConfig?.measuredIterations;
    const rtTrim = rt.data?.benchmarkConfig?.trimInitialCount ?? 0;
    const rtPlatform = rt.data?.environment?.platform;
    const rtArch = rt.data?.environment?.arch;

    if (
      (basePlatform && rtPlatform && basePlatform !== rtPlatform) ||
      (baseArch && rtArch && baseArch !== rtArch)
    ) {
      warnings.push(
        `Nekonzistentní platforma/architektura: ${base.label} (${basePlatform}/${baseArch}) vs. ${rt.label} (${rtPlatform}/${rtArch}).`,
      );
    }

    if (rtN !== baseN || rtTrim !== baseTrim) {
      warnings.push(
        `Nekonzistentní počet iterací: ${base.label} (Celkem=${baseN}, Trim=${baseTrim}) vs. ${rt.label} (Celkem=${rtN}, Trim=${rtTrim}).`,
      );
    }

    const scenarioIds = Object.keys(base.data?.scenarios ?? {});
    for (const scId of scenarioIds) {
      const baseSc = base.data?.scenarios?.[scId];
      const rtSc = rt.data?.scenarios?.[scId];
      if (!baseSc || !rtSc) continue;

      const baseCfg = JSON.stringify(baseSc.config);
      const rtCfg = JSON.stringify(rtSc.config);
      if (baseCfg && rtCfg && baseCfg !== rtCfg) {
        warnings.push(
          `Odlišná konfigurace scénáře "${scId}" mezi ${base.label} (${baseCfg}) a ${rt.label} (${rtCfg}).`,
        );
      }

      if (
        baseSc.checksum !== undefined &&
        rtSc.checksum !== undefined &&
        baseSc.checksum !== rtSc.checksum
      ) {
        checksumMismatches.push(
          `Neshoda kontrolního součtu (checksum) u scénáře "${scId}": ${base.label}=${baseSc.checksumHex} (${baseSc.checksum}) vs. ${rt.label}=${rtSc.checksumHex} (${rtSc.checksum})!`,
        );
      }

      const baseRawIters = base.rawData?.scenarios?.[scId]?.iterations;
      const rtRawIters = rt.rawData?.scenarios?.[scId]?.iterations;
      if (Array.isArray(baseRawIters) && Array.isArray(rtRawIters)) {
        const len = Math.min(baseRawIters.length, rtRawIters.length);
        for (let k = 0; k < len; k++) {
          if (baseRawIters[k].checksum !== rtRawIters[k].checksum) {
            checksumMismatches.push(
              `Neshoda per-iteration checksumu u scénáře "${scId}" (iterace ${k + 1}): ${base.label}=${baseRawIters[k].checksum} vs. ${rt.label}=${rtRawIters[k].checksum}!`,
            );
            break;
          }
        }
      }
    }
  }

  const allScenarioIds = Object.keys(base.data?.scenarios ?? {});
  if (
    allScenarioIds.some(
      (id) => base.data?.scenarios?.[id]?.checksum !== undefined,
    )
  ) {
    console.log(
      "\n  Verifikace deterministických kontrolních součtů (Anti-DCE Checksum):",
    );
    for (const scId of allScenarioIds) {
      const parts = loadedRuntimes
        .map((rt) => {
          const sc = rt.data?.scenarios?.[scId];
          return sc ? `${rt.label}: ${sc.checksumHex ?? "N/A"}` : null;
        })
        .filter(Boolean);
      const allEqual = loadedRuntimes.every(
        (rt) =>
          rt.data?.scenarios?.[scId]?.checksum !== undefined &&
          rt.data?.scenarios?.[scId]?.checksum ===
            base.data?.scenarios?.[scId]?.checksum,
      );
      const status = allEqual ? "✓ SHODNÉ" : "✗ NESHODA";
      console.log(
        `    • ${padRight(scId, 24)} -> [${status}] (${parts.join(" | ")})`,
      );
    }
  }

  if (warnings.length > 0) {
    console.warn(
      "\n  [VAROVÁNÍ METODIKY] Zjištěna nekonzistence mezi porovnávanými výsledky:",
    );
    for (const w of warnings) {
      console.warn(`    ! ${w}`);
    }
  }

  if (checksumMismatches.length > 0) {
    for (const m of checksumMismatches) {
      console.error(`  [CHYBA INTEGRITY CHECKSUMU]: ${m}`);
    }
    throw new Error(
      "Kontrolní součty mezi běhovými prostředími se neshodují!",
    );
  }

  return { allChecksumsMatch: checksumMismatches.length === 0 };
}

/**
 * Vykreslí porovnávací tabulku jednoho scénáře napříč dostupnými běhovými prostředími.
 */
function printScenarioComparison(scenarioId, scenarioTitle, loadedRuntimes) {
  const line = "═".repeat(120);
  const thinLine = "─".repeat(120);

  console.log(`\n${line}`);
  console.log(`  SROVNÁNÍ BĚHOVÝCH PROSTŘEDÍ – ${scenarioTitle}`);
  console.log(line);

  // Hlavička tabulky
  console.log(
    `  ${padRight("Metrika", 26)} | ` +
      `${padRight("Běhové prostředí", 16)} | ` +
      `${padLeft("Medián (p50)", 13)} | ` +
      `${padLeft("IQR", 9)} | ` +
      `${padLeft("p95", 11)} | ` +
      `${padLeft("Tail (p99)", 11)} | ` +
      `${padLeft("Průměr ± σ", 19)}`,
  );
  console.log(`  ${thinLine}`);

  const metricRows = [
    {
      key: "writeMs",
      label: "Doba zápisu (ms)",
      unit: "ms",
      lowerIsBetter: true,
    },
    {
      key: "readMs",
      label: "Doba čtení (ms)",
      unit: "ms",
      lowerIsBetter: true,
    },
    {
      key: "totalMs",
      label: "Celková doba (ms)",
      unit: "ms",
      lowerIsBetter: true,
    },
    {
      key: "writeThroughputMBps",
      label: "Propustnost zápisu (MB/s)",
      unit: "MB/s",
      lowerIsBetter: false,
    },
    {
      key: "readThroughputMBps",
      label: "Propustnost čtení (MB/s)",
      unit: "MB/s",
      lowerIsBetter: false,
    },
    {
      key: "totalThroughputMBps",
      label: "Celková propustnost (MB/s)",
      unit: "MB/s",
      lowerIsBetter: false,
    },
    {
      key: "writeOpsPerSec",
      label: "IOPS zápisu (op/s)",
      unit: "op/s",
      lowerIsBetter: false,
    },
    {
      key: "readOpsPerSec",
      label: "IOPS čtení (op/s)",
      unit: "op/s",
      lowerIsBetter: false,
    },
    {
      key: "totalOpsPerSec",
      label: "Operace za sekundu (op/s)",
      unit: "op/s",
      lowerIsBetter: false,
    },
    {
      key: "rssAfterMB",
      label: "Paměť RSS po běhu (MB)",
      unit: "MB",
      lowerIsBetter: true,
      showMaxInP99: true,
    },
    {
      key: "rssPeakMB",
      label: "Paměť RSS špička (MB)",
      unit: "MB",
      lowerIsBetter: true,
      showMaxInP99: true,
    },
  ];

  for (const metricDef of metricRows) {
    // Najdeme nejlepší hodnotu p50 pro zvýraznění vítěze
    const p50Values = loadedRuntimes
      .map(
        (rt) => rt.data?.scenarios?.[scenarioId]?.metrics?.[metricDef.key]?.p50,
      )
      .filter((v) => typeof v === "number");

    const bestP50 =
      p50Values.length > 0
        ? metricDef.lowerIsBetter
          ? Math.min(...p50Values)
          : Math.max(...p50Values)
        : null;

    loadedRuntimes.forEach((rt, idx) => {
      const m = rt.data?.scenarios?.[scenarioId]?.metrics?.[metricDef.key];
      const metricCell =
        idx === 0 ? padRight(metricDef.label, 26) : padRight("", 26);

      if (!m) {
        console.log(
          `  ${metricCell} | ${padRight(rt.label, 16)} | ${padLeft("N/A", 13)} | ${padLeft("N/A", 9)} | ${padLeft("N/A", 11)} | ${padLeft("N/A", 11)} | ${padLeft("N/A", 19)}`,
        );
        return;
      }

      const isBest = bestP50 !== null && m.p50 === bestP50;
      const rtName = isBest ? `★ ${rt.label}` : `  ${rt.label}`;
      const meanStd = `${formatNum(m.mean, 2)} ± ${formatNum(m.stdDev, 2)}`;
      const tailValue = metricDef.showMaxInP99
        ? `${formatNum(m.max, 2)} (max)`
        : formatNum(m.p99, 2);

      console.log(
        `  ${metricCell} | ` +
          `${padRight(rtName, 16)} | ` +
          `${padLeft(formatNum(m.p50, 2), 13)} | ` +
          `${padLeft(formatNum(m.iqr, 2), 9)} | ` +
          `${padLeft(formatNum(m.p95, 2), 11)} | ` +
          `${padLeft(tailValue, 11)} | ` +
          `${padLeft(meanStd, 19)}`,
      );
    });

    console.log(`  ${thinLine}`);
  }
}

async function main() {
  const resultsDir = path.resolve(__dirname, "results");
  const loadedRuntimes = [];

  for (const rt of RUNTIMES) {
    const data = await loadSummaryIfExists(resultsDir, rt.file);
    const rawData = await loadSummaryIfExists(resultsDir, rt.rawFile);
    if (data) {
      loadedRuntimes.push({
        ...rt,
        version: data.environment?.version ?? "unknown",
        data,
        rawData,
      });
    }
  }

  if (loadedRuntimes.length === 0) {
    console.error("Nebyla nalezena žádná summary data ve složce results/.");
    process.exitCode = 1;
    return;
  }

  console.log(
    "\n╔══════════════════════════════════════════════════════════════════════════════════════════════════════════╗",
  );
  console.log(
    "║          KŘÍŽOVÉ POROVNÁNÍ: KATEGORIE 2 – SOUBOROVÉ I/O OPERACE (NODE.JS vs. DENO vs. BUN)               ║",
  );
  console.log(
    "╚══════════════════════════════════════════════════════════════════════════════════════════════════════════╝",
  );

  for (const rt of loadedRuntimes) {
    const cfg = rt.data.benchmarkConfig ?? {};
    const totalN = cfg.totalIterations ?? cfg.measuredIterations ?? 45;
    const targetN = cfg.targetSteadyStateIterations ?? 30;
    const trimK = cfg.trimInitialCount ?? 0;
    const globalHex = rt.data.globalChecksum?.hex ?? "N/A";
    console.log(
      `  • ${padRight(rt.label, 10)} : ${rt.version} (Celkem = ${totalN}, Cíl steady-state = ${targetN}, Trim = ${trimK}, Checksum = ${globalHex})`,
    );
  }
  console.log(
    "  (Předběžné statistiky nad souvislým záznamem; finální oříznutí náběhu probíhá v EDA nad file_io_raw_<runtime>.json)",
  );
  console.log("  (★ označuje nejlepší medián p50 v dané disciplíně)");

  const { allChecksumsMatch } = validateMethodologyAndChecksums(loadedRuntimes);

  const scenarioDefs = [
    {
      id: "large-file-100mb",
      title: "Varianta A: Sekvenční streamování – Velký soubor (1× 100 MB)",
    },
    {
      id: "small-files-1000x4kb",
      title: "Varianta B: Systémová režie – Malé soubory (1 000× 4 KB)",
    },
  ];

  const unifiedComparison = {
    category: "02-file-io",
    generatedAt: new Date().toISOString(),
    warmupStrategy: "continuous-recorded-for-eda",
    stabilizationPauseRemoved: true,
    preliminarySummary: true,
    allChecksumsVerified: allChecksumsMatch,
    perIterationChecksumsVerified: allChecksumsMatch,
    environments: {},
    scenarios: {},
  };

  for (const rt of loadedRuntimes) {
    unifiedComparison.environments[rt.key] = rt.data.environment;
  }

  for (const sc of scenarioDefs) {
    printScenarioComparison(sc.id, sc.title, loadedRuntimes);

    unifiedComparison.scenarios[sc.id] = {
      title: sc.title,
      checksumHex:
        loadedRuntimes[0]?.data?.scenarios?.[sc.id]?.checksumHex ?? null,
      runtimes: {},
    };

    for (const rt of loadedRuntimes) {
      const scData = rt.data?.scenarios?.[sc.id];
      if (scData) {
        unifiedComparison.scenarios[sc.id].runtimes[rt.key] = {
          checksum: scData.checksum ?? null,
          checksumHex: scData.checksumHex ?? null,
          p50WriteMs: scData.metrics.writeMs.p50,
          p99WriteMs: scData.metrics.writeMs.p99,
          p50ReadMs: scData.metrics.readMs.p50,
          p99ReadMs: scData.metrics.readMs.p99,
          p50TotalMs: scData.metrics.totalMs.p50,
          p99TotalMs: scData.metrics.totalMs.p99,
          p50WriteThroughputMBps: scData.metrics.writeThroughputMBps.p50,
          p50ReadThroughputMBps: scData.metrics.readThroughputMBps.p50,
          p50TotalThroughputMBps: scData.metrics.totalThroughputMBps.p50,
          p50WriteOpsPerSec: scData.metrics.writeOpsPerSec.p50,
          p50ReadOpsPerSec: scData.metrics.readOpsPerSec.p50,
          p50TotalOpsPerSec: scData.metrics.totalOpsPerSec.p50,
          p50RssAfterMB: scData.metrics.rssAfterMB.p50,
          maxRssAfterMB: scData.metrics.rssAfterMB.max,
          maxRssPeakMB: scData.metrics.rssPeakMB?.max ?? scData.metrics.rssAfterMB.max,
          fullMetrics: scData.metrics,
        };
      }
    }
  }

  const comparisonPath = await saveJsonResult(
    resultsDir,
    "file_io_comparison.json",
    unifiedComparison,
  );
  console.log(
    `\n  [INFO] Sjednocený porovnávací JSON uložen do: ${comparisonPath}\n`,
  );
}

main().catch((err) => {
  console.error("\n[CHYBA POROVNÁNÍ]:", err);
  process.exitCode = 1;
});
