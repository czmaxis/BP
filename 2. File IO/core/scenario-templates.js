/**
 * Sdílené šablony scénářů pro Kategorii 2: Souborové I/O operace.
 * Oddělují společnou metodiku měření (příprava dat, časování performance.now(),
 * měření RSS paměti, kontrola integrity a cleanup) od nativních I/O volání
 * jednotlivých prostředí (Node.js, Deno, Bun).
 */

import path from "node:path";
import {
  ensureCleanDir,
  ensureDir,
  generateRandomBuffer,
  removeSafe,
} from "./fs-helper.js";
import { detectRuntime, getRssBytes } from "./runtime.js";
import {
  bytesToMB,
  computeIterationMetrics,
  consumeBlackhole,
  round,
} from "./stats.js";

/**
 * Univerzální šablona pro Variantu A (Sekvenční streamování – Velký soubor 100 MB).
 * Přijímá nativní funkce streamWriteFile a streamReadFile daného běhového prostředí.
 */
export function createLargeFileScenarioTemplate({
  tempDir,
  totalSizeBytes = 100 * 1024 * 1024,
  chunkSizeBytes = 64 * 1024,
  fileName = "large_test_100mb.bin",
  subDir = `large_file_${detectRuntime()}`,
  cleanupCooldownMs = 20,
  description,
  streamWriteFile,
  streamReadFile,
}) {
  const scenarioDir = path.resolve(tempDir, subDir);
  const filePath = path.join(scenarioDir, fileName);
  const totalSizeMB = bytesToMB(totalSizeBytes);

  // Předgenerování deterministického 64KB chunku pro zápis a předalokování 64KB bufferu pro čtení mimo měřenou část
  const chunkBuffer = generateRandomBuffer(chunkSizeBytes, 0x20260201);
  const baseFirstByte = chunkBuffer[0];
  const readBuffer = generateRandomBuffer(chunkSizeBytes, 0x20260202);

  return {
    id: "large-file-100mb",
    name: "Varianta A: Sekvenční streamování (1x 100 MB)",
    description,
    config: {
      totalSizeBytes,
      totalSizeMB: round(totalSizeMB, 2),
      chunkSizeBytes,
      fileCount: 1,
      cleanupCooldownMs,
    },

    async setup() {
      chunkBuffer[0] = baseFirstByte;
      await ensureCleanDir(scenarioDir);
    },

    async runIteration(iterationIndex, scenarioStartPerf = 0) {
      // Deterministická mutace prvního bajtu bufferu podle iterationIndex mimo měřený čas
      chunkBuffer[0] = (baseFirstByte + iterationIndex) & 0xff;

      const rssBeforeBytes = getRssBytes();

      // 1. Měření streamovaného zápisu
      const writeStart = performance.now();
      const bytesWritten = await streamWriteFile(
        filePath,
        chunkBuffer,
        totalSizeBytes,
      );
      const writeEnd = performance.now();
      const rssAfterWriteBytes = getRssBytes();

      // 2. Měření sekvenčního čtení po blocích chunkSizeBytes do předalokovaného readBufferu
      const readStart = performance.now();
      const readRes = await streamReadFile(
        filePath,
        chunkSizeBytes,
        readBuffer,
      );
      const readEnd = performance.now();
      const elapsedSinceStartMs =
        scenarioStartPerf > 0
          ? readEnd - scenarioStartPerf
          : readEnd - writeStart;
      const rssAfterBytes = getRssBytes();

      const bytesRead =
        typeof readRes === "object" && readRes !== null
          ? readRes.bytesRead
          : readRes;
      const checksum =
        typeof readRes === "object" && readRes !== null ? readRes.checksum : 1;

      if (bytesWritten !== totalSizeBytes || bytesRead !== totalSizeBytes) {
        throw new Error(
          `Nekonzistentní velikost přenesených dat: zapsáno=${bytesWritten}, přečteno=${bytesRead}, očekáváno=${totalSizeBytes}`,
        );
      }

      // Úklid po iteraci a zachovaná klidová prodleva (cleanupCooldownMs = 20 ms) striktně mimo měřený čas operace
      await removeSafe(filePath);
      if (cleanupCooldownMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, cleanupCooldownMs));
      }

      return computeIterationMetrics({
        iterationIndex,
        elapsedSinceStartMs,
        bytesProcessed: totalSizeBytes,
        fileCount: 1,
        writeMs: writeEnd - writeStart,
        readMs: readEnd - readStart,
        checksum,
        rssBeforeBytes,
        rssAfterWriteBytes,
        rssAfterBytes,
        opsDecimals: 3,
      });
    },

    async cleanup() {
      await removeSafe(scenarioDir);
    },
  };
}

/**
 * Univerzální šablona pro Variantu B (Systémová režie – 1 000 malých 4KB souborů).
 * Přijímá nativní funkce writeSingleFile a readSingleFile daného běhového prostředí.
 */
export function createSmallFilesScenarioTemplate({
  tempDir,
  fileCount = 1000,
  fileSizeBytes = 4096,
  subDir = "small_files",
  cleanupCooldownMs = 50,
  description,
  writeSingleFile,
  readSingleFile,
}) {
  const runtime = detectRuntime();
  const scenarioDir = path.resolve(tempDir, `${subDir}_${runtime}`);
  const totalSizeBytes = fileCount * fileSizeBytes;
  const totalSizeMB = bytesToMB(totalSizeBytes);

  // Předgenerování deterministického 4KB bufferu a cest k souborům mimo měřený interval
  const fileBuffer = generateRandomBuffer(fileSizeBytes, 0x20260203);
  const baseSmallFirstByte = fileBuffer[0];
  const filePaths = Array.from({ length: fileCount }, (_, i) =>
    path.join(scenarioDir, `small_${String(i).padStart(4, "0")}.bin`),
  );

  return {
    id: "small-files-1000x4kb",
    name: "Varianta B: Systémová režie – Malé soubory (1 000x 4 KB)",
    description,
    config: {
      fileCount,
      fileSizeBytes,
      totalSizeBytes,
      totalSizeMB: round(totalSizeMB, 2),
      cleanupCooldownMs,
    },

    async setup() {
      fileBuffer[0] = baseSmallFirstByte;
      await ensureCleanDir(scenarioDir);
    },

    async runIteration(iterationIndex, scenarioStartPerf = 0) {
      // Příprava složky před měřením (bez duplicitního mazání – složka byla smazána na konci předchozí iterace)
      await ensureDir(scenarioDir);

      // Deterministická mutace prvního bajtu bufferu podle iterationIndex mimo měřený čas
      fileBuffer[0] = (baseSmallFirstByte + iterationIndex) & 0xff;

      const rssBeforeBytes = getRssBytes();

      // 1. Měření paralelního zápisu 1 000 souborů
      const writeStart = performance.now();
      await Promise.all(
        filePaths.map((filePath) => writeSingleFile(filePath, fileBuffer)),
      );
      const writeEnd = performance.now();
      const rssAfterWriteBytes = getRssBytes();

      // 2. Měření paralelního čtení 1 000 souborů
      // Komutativní a asociativní 32bitový modulární součet zaručuje bitově identický checksum
      // bez ohledu na pořadí dokončení asynchronních Promise v Promise.all.
      const readStart = performance.now();
      let checksum = 0;
      let bytesRead = 0;
      await Promise.all(
        filePaths.map((filePath) =>
          readSingleFile(filePath).then((buf) => {
            const len = buf.byteLength;
            bytesRead += len;
            checksum = (checksum + buf[0] + buf[len - 1] + len) | 0;
          }),
        ),
      );
      const readEnd = performance.now();
      const elapsedSinceStartMs =
        scenarioStartPerf > 0
          ? readEnd - scenarioStartPerf
          : readEnd - writeStart;
      if (checksum === 0) checksum = 1;
      consumeBlackhole(checksum);
      const rssAfterBytes = getRssBytes();

      if (bytesRead !== totalSizeBytes) {
        throw new Error(
          `Nekonzistentní velikost přečtených dat: přečteno=${bytesRead}, očekáváno=${totalSizeBytes}`,
        );
      }

      // Úklid všech 1 000 souborů a zachovaná klidová prodleva (cleanupCooldownMs = 50 ms) striktně mimo měřený čas operace
      await removeSafe(scenarioDir);
      if (cleanupCooldownMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, cleanupCooldownMs));
      }

      return computeIterationMetrics({
        iterationIndex,
        elapsedSinceStartMs,
        bytesProcessed: totalSizeBytes,
        fileCount,
        writeMs: writeEnd - writeStart,
        readMs: readEnd - readStart,
        checksum,
        rssBeforeBytes,
        rssAfterWriteBytes,
        rssAfterBytes,
        opsDecimals: 2,
      });
    },

    async cleanup() {
      await removeSafe(scenarioDir);
    },
  };
}

