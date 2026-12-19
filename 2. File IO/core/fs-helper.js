/**
 * Správa souborového systému, generování náhodných binárních dat,
 * načítání konfigurace (config.json) a export výsledků do JSON.
 * Plně kompatibilní s Node.js, Deno i Bun.
 */

import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { detectRuntime, getCliArgs } from "./runtime.js";

/**
 * Deterministický 32bitový pseudonáhodný generátor (Mulberry32).
 * Zajišťuje bitově identická vysokooentropická binární data v Node.js, Deno i Bun.
 *
 * @param {number} [seed=0x20260201]
 * @returns {() => number}
 */
export function createSeededPrng(seed = 0x20260201) {
  let state = seed >>> 0;
  return function nextUint32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/**
 * Vygeneruje binární buffer (Buffer / Uint8Array) naplněný deterministickými pseudonáhodnými bajty (Mulberry32).
 * Vysoká entropie brání optimalizacím souborového systému (sparse files, komprese nulových bloků)
 * a pevný seed zároveň garantuje 100% bitovou shodu vstupních dat i kontrolních součtů napříč Node.js, Deno a Bun.
 * Volá se před samotným měřením, aby režie PRNG neovlivnila měřený čas I/O.
 *
 * @param {number} sizeBytes Velikost bufferu v bajtech
 * @param {number} [seed=0x20260201] Seed deterministického generátoru
 * @returns {Buffer | Uint8Array}
 */
export function generateRandomBuffer(sizeBytes, seed = 0x20260201) {
  const prng = createSeededPrng(seed);
  // V Node.js a Bunu Buffer.allocUnsafeSlow zajišťuje samostatný nepoolovaný ArrayBuffer (byteOffset === 0),
  // identicky k new Uint8Array(sizeBytes) v Denu.
  const buffer =
    detectRuntime() === "deno"
      ? new Uint8Array(sizeBytes)
      : Buffer.allocUnsafeSlow(sizeBytes);

  let offset = 0;
  const limit4 = sizeBytes - (sizeBytes % 4);
  while (offset < limit4) {
    const word = prng();
    buffer[offset] = word & 0xff;
    buffer[offset + 1] = (word >>> 8) & 0xff;
    buffer[offset + 2] = (word >>> 16) & 0xff;
    buffer[offset + 3] = (word >>> 24) & 0xff;
    offset += 4;
  }
  if (offset < sizeBytes) {
    let word = prng();
    while (offset < sizeBytes) {
      buffer[offset++] = word & 0xff;
      word >>>= 8;
    }
  }
  return buffer;
}

/**
 * Alias pro generateRandomBuffer (pro kompatibilitu s typovanými scénáři v Deno a Bun).
 */
export const generateRandomBytes = generateRandomBuffer;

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
 * Bezpečně odstraní soubor nebo adresář včetně obsahu v Node.js, Deno i Bun.
 *
 * @param {string} targetPath
 */
export async function removeSafe(targetPath) {
  if (detectRuntime() === "deno") {
    try {
      await globalThis.Deno.remove(targetPath, { recursive: true });
    } catch (err) {
      if (!(err instanceof globalThis.Deno.errors.NotFound)) {
        throw err;
      }
    }
    return;
  }
  await rm(targetPath, { recursive: true, force: true });
}

/**
 * Zajistí existenci adresáře (vytvoří jej, pokud neexistuje, bez mazání) v Node.js, Deno i Bun.
 *
 * @param {string} dirPath
 */
export async function ensureDir(dirPath) {
  if (detectRuntime() === "deno") {
    await globalThis.Deno.mkdir(dirPath, { recursive: true });
    return;
  }
  await mkdir(dirPath, { recursive: true });
}

/**
 * Zajistí čistý adresář (smaže existující obsah a znovu jej vytvoří) v Node.js, Deno i Bun.
 *
 * @param {string} dirPath
 */
export async function ensureCleanDir(dirPath) {
  await removeSafe(dirPath);
  await ensureDir(dirPath);
}

/**
 * Načte konfiguraci z config.json a aplikuje případné CLI přepínače
 * (--quick, --iterations=N, --total-iterations=N, --trim-initial=K, --scenario=large|small) v Node.js, Deno i Bun.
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
    } else if (arg.startsWith("--scenario=")) {
      const scenario = arg.split("=")[1].toLowerCase();
      if (scenario === "large" || scenario === "large-file") {
        config.scenarios.largeFile.enabled = true;
        config.scenarios.smallFiles.enabled = false;
      } else if (scenario === "small" || scenario === "small-files") {
        config.scenarios.largeFile.enabled = false;
        config.scenarios.smallFiles.enabled = true;
      } else {
        throw new Error(
          `Neznámý scénář v parametru ${arg}. Povolené hodnoty: large, small.`,
        );
      }
    }
  }

  return config;
}

/**
 * Uloží objekt dat jako formátovaný JSON soubor do výsledkového adresáře
 * s využitím nativního zápisu daného běhového prostředí (Node.js, Deno, Bun).
 *
 * @param {string} resultsDir Cílový adresář výsledků
 * @param {string} fileName Název výstupního JSON souboru
 * @param {object} data Data k serializaci
 * @returns {Promise<string>} Absolutní cesta k uloženému souboru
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
 * Sestaví a vyexportuje kompletní výsledky benchmarku (raw i summary JSON)
 * pro aktuální běhové prostředí (Node.js, Deno nebo Bun).
 */
export async function exportBenchmarkResults({
  resultsDir,
  category,
  environment,
  benchmarkConfig,
  globalChecksum,
  allRawScenarios,
  allSummaryScenarios,
  filePrefix = "file_io",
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

