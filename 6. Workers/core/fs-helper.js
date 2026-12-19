/**
 * Správa souborového systému, načítání konfigurace (config.json)
 * a export výsledků Worker benchmarku do JSON.
 * Plně kompatibilní s Node.js, Deno i Bun.
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { detectRuntime, getCliArgs } from "./runtime.js";

/**
 * Ověří existenci souboru na disku.
 *
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Načte konfiguraci z config.json a aplikuje případné CLI přepínače
 * (--quick, --iterations=N, --total-iterations=N, --trim-initial=K, --workers=W, --scenario=spawn|message|shared).
 *
 * @param {string} [projectRoot=process.cwd()] Kořenový adresář projektu
 */
export async function loadConfig(projectRoot = process.cwd()) {
  const configPath = path.resolve(projectRoot, "config.json");
  const runtime = detectRuntime();

  let raw;
  if (runtime === "deno") {
    raw = await globalThis.Deno.readTextFile(configPath);
  } else if (runtime === "bun") {
    raw = await globalThis.Bun.file(configPath).text();
  } else {
    raw = await readFile(configPath, "utf-8");
  }

  const config = JSON.parse(raw);
  const cliArgs = getCliArgs();

  if (cliArgs.includes("--quick")) {
    if (
      !cliArgs.some(
        (a) =>
          a.startsWith("--iterations=") || a.startsWith("--total-iterations="),
      )
    ) {
      config.benchmark.totalIterations = 6;
    }
  }

  for (const arg of cliArgs) {
    if (
      arg.startsWith("--iterations=") ||
      arg.startsWith("--total-iterations=")
    ) {
      const parsed = Number.parseInt(arg.split("=")[1], 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(
          `Neplatná hodnota parametru ${arg}. Celkový počet iterací musí být celé číslo >= 1.`,
        );
      }
      config.benchmark.totalIterations = parsed;
    } else if (arg.startsWith("--trim-initial=")) {
      const parsed = Number.parseInt(arg.split("=")[1], 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(
          `Neplatná hodnota parametru ${arg}. Počet oříznutých úvodních iterací musí být celé číslo >= 0.`,
        );
      }
      config.benchmark.trimInitialCount = parsed;
    } else if (arg.startsWith("--workers=")) {
      const parsed = Number.parseInt(arg.split("=")[1], 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(
          `Neplatná hodnota parametru ${arg}. Počet workerů musí být celé číslo >= 1.`,
        );
      }
      config.benchmark.workerCount = parsed;
    } else if (arg.startsWith("--scenario=")) {
      const sc = arg.split("=")[1].toLowerCase();
      const map = {
        spawn: "spawnOverhead",
        "spawn-overhead": "spawnOverhead",
        message: "messagePassing",
        "message-passing": "messagePassing",
        shared: "sharedMemory",
        "shared-memory": "sharedMemory",
      };
      const targetKey = map[sc] || sc;
      if (!config.scenarios[targetKey]) {
        throw new Error(
          `Neznámý scénář "${sc}". Povolené hodnoty: spawn, message, shared.`,
        );
      }
      for (const key of Object.keys(config.scenarios)) {
        config.scenarios[key].enabled = key === targetKey;
      }
    }
  }

  return config;
}

/**
 * Uloží objekt dat jako formátovaný JSON soubor do výsledkového adresáře.
 */
export async function saveJsonResult(resultsDir, fileName, data) {
  const runtime = detectRuntime();
  const fullPath = path.resolve(resultsDir, fileName);
  const jsonContent = JSON.stringify(data, null, 2);

  if (runtime === "deno") {
    await globalThis.Deno.mkdir(resultsDir, { recursive: true });
    await globalThis.Deno.writeTextFile(fullPath, jsonContent);
  } else if (runtime === "bun") {
    await mkdir(resultsDir, { recursive: true });
    await globalThis.Bun.write(fullPath, jsonContent);
  } else {
    await mkdir(resultsDir, { recursive: true });
    await writeFile(fullPath, jsonContent, "utf-8");
  }

  return fullPath;
}

/**
 * Sestaví a vyexportuje kompletní výsledky Worker benchmarku (raw i summary JSON)
 * pro aktuální běhové prostředí (Node.js, Deno nebo Bun).
 */
export async function exportBenchmarkResults({
  resultsDir,
  category = "06-workers",
  environment,
  benchmarkConfig,
  globalChecksum,
  allRawScenarios,
  allSummaryScenarios,
  filePrefix = "workers",
}) {
  const runtimeSuffix = environment.runtime;
  const rawFileName = `${filePrefix}_raw_${runtimeSuffix}.json`;
  const summaryFileName = `${filePrefix}_summary_${runtimeSuffix}.json`;

  const rawPayload = {
    category,
    environment,
    benchmarkConfig,
    globalChecksum,
    scenarios: allRawScenarios,
  };

  const summaryPayload = {
    category,
    environment,
    benchmarkConfig,
    globalChecksum,
    scenarios: allSummaryScenarios,
  };

  const savedRawPath = await saveJsonResult(
    resultsDir,
    rawFileName,
    rawPayload,
  );
  const savedSummaryPath = await saveJsonResult(
    resultsDir,
    summaryFileName,
    summaryPayload,
  );

  return { savedRawPath, savedSummaryPath };
}
