/**
 * Externí vícevláknový HTTP/1.1 keep-alive zátěžový generátor (Load Generator).
 *
 * Spouští se jako samostatný OS proces (mimo proces testovaného HTTP serveru),
 * aby nikdy nesoutěžil s měřeným serverem o Event Loop ani Garbage Collector.
 * Využívá `node:worker_threads` a nízkoúrovňové TCP sockety (`node:net`) s předalokovanými
 * HTTP/1.1 buffery a `TCP_NODELAY`, čímž dosahuje minimální klientské režie.
 *
 * Zaznamenává 100 % všech požadavků od 1. do poslední sekundy běhu bez rizika přetečení
 * pomocí předalokovaných víceúrovňových sekundových histogramů latencí (`Uint32Array`)
 * a přesných součtových momentů (`Float64Array`) bez jediného periodického timeru či
 * alokace na horké cestě. Kompaktní řídký histogram (`latencyHistogram`) v každé sekundě
 * `timeSeries` umožňuje v EDA i při volitelném ořezu `trimInitialCount` vypočítat
 * matematicky exaktní percentily p50, p95 a p99 nad libovolným ustáleným časovým oknem.
 *
 * Použití:
 *   node core/http-load-client.js --url=http://127.0.0.1:3000/plaintext --method=GET --connections=50 --duration=45 --sample-interval=1
 */

import net from "node:net";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { bytesToMB, round } from "./stats.js";

const CRLF_CRLF = Buffer.from("\r\n\r\n");
const CONTENT_LENGTH_MATCH = /content-length:\s*(\d+)/i;

/**
 * Počet přihrádek víceúrovňového histogramu latencí pro jednu sekundu:
 * - [0, 10) ms       krok 0.01 ms (10 µs)  -> indexy    0 ..  999 (1000 přihrádek)
 * - [10, 100) ms     krok 0.1  ms (100 µs) -> indexy 1000 .. 1899 ( 900 přihrádek)
 * - [100, 1000) ms   krok 1    ms          -> indexy 1900 .. 2799 ( 900 přihrádek)
 * - [1000, 10000) ms krok 10   ms          -> indexy 2800 .. 3699 ( 900 přihrádek)
 * - [10000, 60000)ms krok 100  ms          -> indexy 3700 .. 4199 ( 500 přihrádek)
 * - [60000, +∞) ms   overflow              -> index  4200          (   1 přihrádka)
 */
export const HISTOGRAM_BUCKET_COUNT = 4201;

export const LATENCY_HISTOGRAM_SCHEMA = {
  format: "bucketIndex:count,...",
  unit: "ms",
  totalBuckets: HISTOGRAM_BUCKET_COUNT,
  tiers: [
    { startIndex: 0, endIndex: 999, minMs: 0, maxMs: 10, stepMs: 0.01 },
    { startIndex: 1000, endIndex: 1899, minMs: 10, maxMs: 100, stepMs: 0.1 },
    { startIndex: 1900, endIndex: 2799, minMs: 100, maxMs: 1000, stepMs: 1 },
    { startIndex: 2800, endIndex: 3699, minMs: 1000, maxMs: 10000, stepMs: 10 },
    {
      startIndex: 3700,
      endIndex: 4199,
      minMs: 10000,
      maxMs: 60000,
      stepMs: 100,
    },
    {
      startIndex: 4200,
      endIndex: 4200,
      minMs: 60000,
      maxMs: null,
      stepMs: null,
      overflow: true,
    },
  ],
};

/**
 * Převede naměřenou latenci v milisekundách na index přihrádky víceúrovňového histogramu.
 *
 * @param {number} ms
 * @returns {number}
 */
export function latencyMsToBucketIndex(ms) {
  if (!(ms > 0)) return 0;
  if (ms < 10) return Math.floor(ms * 100);
  if (ms < 100) return 1000 + Math.floor((ms - 10) * 10);
  if (ms < 1000) return 1900 + Math.floor(ms - 100);
  if (ms < 10000) return 2800 + Math.floor((ms - 1000) / 10);
  if (ms < 60000) return 3700 + Math.floor((ms - 10000) / 100);
  return 4200;
}

/**
 * Vrátí dolní mez (ms) a šířku kroku (ms) pro daný index přihrádky histogramu.
 *
 * @param {number} idx
 * @returns {{ lo: number, step: number }}
 */
export function getHistogramBucketBounds(idx) {
  if (idx < 1000) return { lo: idx * 0.01, step: 0.01 };
  if (idx < 1900) return { lo: 10 + (idx - 1000) * 0.1, step: 0.1 };
  if (idx < 2800) return { lo: 100 + (idx - 1900), step: 1 };
  if (idx < 3700) return { lo: 1000 + (idx - 2800) * 10, step: 10 };
  if (idx < 4200) return { lo: 10000 + (idx - 3700) * 100, step: 100 };
  return { lo: 60000, step: 0 };
}

/**
 * Serializuje nenulové přihrádky histogramu do kompaktního řetězce `"idx:count,..."`.
 *
 * @param {Uint32Array} hist
 * @param {number} [startOffset=0]
 * @param {number} [bucketCount=HISTOGRAM_BUCKET_COUNT]
 * @returns {string}
 */
export function encodeSparseLatencyHistogram(
  hist,
  startOffset = 0,
  bucketCount = HISTOGRAM_BUCKET_COUNT,
) {
  const parts = [];
  for (let i = 0; i < bucketCount; i++) {
    const c = hist[startOffset + i];
    if (c > 0) {
      parts.push(`${i}:${c}`);
    }
  }
  return parts.join(",");
}

/**
 * Dekóduje kompaktní řetězec `"idx:count,..."` a přičte četnosti do cílového histogramu.
 *
 * @param {string} encoded
 * @param {Uint32Array} targetHist
 * @returns {number} Počet přičtených vzorků
 */
export function decodeSparseLatencyHistogramInto(encoded, targetHist) {
  if (!encoded || typeof encoded !== "string") return 0;
  let added = 0;
  const entries = encoded.split(",");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const colonIdx = entry.indexOf(":");
    if (colonIdx === -1) continue;
    const idx = Number.parseInt(entry.slice(0, colonIdx), 10);
    const count = Number.parseInt(entry.slice(colonIdx + 1), 10);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < targetHist.length &&
      Number.isInteger(count) &&
      count > 0
    ) {
      targetHist[idx] += count;
      added += count;
    }
  }
  return added;
}

/**
 * Vypočítá percentil z histogramu (s lineární interpolací uvnitř cílové přihrádky
 * a oříznutím do exaktního rozsahu [exactMin, exactMax]).
 *
 * @param {Uint32Array} hist
 * @param {number} totalCount
 * @param {number} percentile
 * @param {number} [exactMin=0]
 * @param {number} [exactMax=Infinity]
 * @param {number} [startOffset=0]
 * @returns {number}
 */
export function calculatePercentileFromHistogram(
  hist,
  totalCount,
  percentile,
  exactMin = 0,
  exactMax = Number.POSITIVE_INFINITY,
  startOffset = 0,
) {
  if (totalCount <= 0) return 0;
  if (totalCount === 1 && Number.isFinite(exactMin)) return exactMin;

  const targetRank = (percentile / 100) * (totalCount - 1) + 1;
  let cum = 0;

  for (let i = 0; i < HISTOGRAM_BUCKET_COUNT; i++) {
    const c = hist[startOffset + i];
    if (c === 0) continue;

    const nextCum = cum + c;
    if (nextCum >= targetRank) {
      const { lo, step } = getHistogramBucketBounds(i);
      const frac = Math.min(1, Math.max(0, (targetRank - cum - 0.5) / c));
      let val = lo + frac * step;
      if (Number.isFinite(exactMin) && val < exactMin) val = exactMin;
      if (Number.isFinite(exactMax) && val > exactMax) val = exactMax;
      return val;
    }
    cum = nextCum;
  }

  return Number.isFinite(exactMax) ? exactMax : 60000;
}

/**
 * Spočítá kompletní statistiky latencí (min, p50, p95, p99, max, mean, stdDev)
 * z histogramu a volitelných přesných součtových momentů.
 *
 * @param {Uint32Array} hist
 * @param {{ count?: number, sum?: number, sumSq?: number, min?: number, max?: number, startOffset?: number }} [meta]
 * @returns {{ min: number, p50: number, p95: number, p99: number, max: number, mean: number, stdDev: number }}
 */
export function summarizeLatencyHistogram(hist, meta = {}) {
  const startOffset = meta.startOffset ?? 0;

  let count = meta.count;
  if (typeof count !== "number") {
    count = 0;
    for (let i = 0; i < HISTOGRAM_BUCKET_COUNT; i++) {
      count += hist[startOffset + i];
    }
  }

  if (count <= 0) {
    return {
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
      stdDev: 0,
    };
  }

  let exactMin =
    typeof meta.min === "number" && Number.isFinite(meta.min)
      ? meta.min
      : Number.POSITIVE_INFINITY;
  let exactMax =
    typeof meta.max === "number" && Number.isFinite(meta.max)
      ? meta.max
      : 0;
  let sum = meta.sum;
  let sumSq = meta.sumSq;

  const needMoments = typeof sum !== "number" || typeof sumSq !== "number";
  if (needMoments || !Number.isFinite(exactMin) || exactMax <= 0) {
    let estSum = 0;
    let estSumSq = 0;
    let firstLo = Number.POSITIVE_INFINITY;
    let lastHi = 0;
    for (let i = 0; i < HISTOGRAM_BUCKET_COUNT; i++) {
      const c = hist[startOffset + i];
      if (c === 0) continue;
      const { lo, step } = getHistogramBucketBounds(i);
      const mid = lo + step * 0.5;
      if (firstLo === Number.POSITIVE_INFINITY) firstLo = lo;
      lastHi = lo + step;
      if (needMoments) {
        estSum += c * mid;
        estSumSq += c * mid * mid;
      }
    }
    if (!Number.isFinite(exactMin)) exactMin = Number.isFinite(firstLo) ? firstLo : 0;
    if (exactMax <= 0) exactMax = lastHi;
    if (needMoments) {
      sum = estSum;
      sumSq = estSumSq;
    }
  }

  const mean = sum / count;
  let stdDev = 0;
  if (count > 1) {
    const variance = Math.max(0, (sumSq - (sum * sum) / count) / (count - 1));
    stdDev = Math.sqrt(variance);
  }

  return {
    min: round(exactMin, 3),
    p50: round(
      calculatePercentileFromHistogram(
        hist,
        count,
        50,
        exactMin,
        exactMax,
        startOffset,
      ),
      3,
    ),
    p95: round(
      calculatePercentileFromHistogram(
        hist,
        count,
        95,
        exactMin,
        exactMax,
        startOffset,
      ),
      3,
    ),
    p99: round(
      calculatePercentileFromHistogram(
        hist,
        count,
        99,
        exactMin,
        exactMax,
        startOffset,
      ),
      3,
    ),
    max: round(exactMax, 3),
    mean: round(mean, 3),
    stdDev: round(stdDev, 3),
  };
}

/**
 * Sestaví surový HTTP/1.1 požadavek do Bufferu před spuštěním měření.
 */
function buildHttpRequestBuffer({ host, port, method, path, body }) {
  const bodyBuf = body ? Buffer.from(body, "utf-8") : null;
  const headers = [
    `${method} ${path} HTTP/1.1`,
    `Host: ${host}:${port}`,
    "Connection: keep-alive",
  ];

  if (bodyBuf && bodyBuf.byteLength > 0) {
    headers.push("Content-Type: application/json");
    headers.push(`Content-Length: ${bodyBuf.byteLength}`);
  }

  const headerBuf = Buffer.from(`${headers.join("\r\n")}\r\n\r\n`, "utf-8");
  return bodyBuf ? Buffer.concat([headerBuf, bodyBuf]) : headerBuf;
}

/**
 * Logika jednoho klientského worker vlákna – spravuje přidělenou sadu TCP keep-alive spojení.
 * Všechny metriky ukládá bez alokací do předalokovaných typovaných polí a sekundových histogramů.
 */
function runWorkerThread(cfg) {
  const {
    host,
    port,
    method,
    path,
    body,
    connections,
    durationMs,
    sampleIntervalMs = 1000,
    numBuckets = Math.max(1, Math.ceil(durationMs / sampleIntervalMs)),
  } = cfg;

  const requestBuffer = buildHttpRequestBuffer({
    host,
    port,
    method,
    path,
    body,
  });

  // Předalokované sekundové histogramy latencí a momenty (nulové GC pauzy, žádné přetečení)
  const bucketHistograms = new Uint32Array(numBuckets * HISTOGRAM_BUCKET_COUNT);
  const bucketRequests = new Uint32Array(numBuckets);
  const bucketBytes = new Float64Array(numBuckets);
  const bucketErrors = new Uint32Array(numBuckets);
  const bucketLatencySum = new Float64Array(numBuckets);
  const bucketLatencySumSq = new Float64Array(numBuckets);
  const bucketLatencyMin = new Float64Array(numBuckets).fill(
    Number.POSITIVE_INFINITY,
  );
  const bucketLatencyMax = new Float64Array(numBuckets);

  let totalRequests = 0;
  let totalBytes = 0;
  let errors = 0;
  let active = true;

  const sockets = [];
  let closedSockets = 0;
  let finished = false;

  const startTime = performance.now();
  const deadline = startTime + durationMs;

  function resolveBucketIndex(nowPerf) {
    const rawIdx = Math.floor((nowPerf - startTime) / sampleIntervalMs);
    if (rawIdx <= 0) return 0;
    if (rawIdx >= numBuckets) return numBuckets - 1;
    return rawIdx;
  }

  function finishWorker() {
    if (finished) return;
    finished = true;
    active = false;
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        // Ignorujeme chybu při zavírání socketu
      }
    }
    const elapsedMs = performance.now() - startTime;
    parentPort.postMessage(
      {
        totalRequests,
        totalBytes,
        errors,
        elapsedMs,
        bucketHistogramsBuffer: bucketHistograms.buffer,
        bucketRequestsBuffer: bucketRequests.buffer,
        bucketBytesBuffer: bucketBytes.buffer,
        bucketErrorsBuffer: bucketErrors.buffer,
        bucketLatencySumBuffer: bucketLatencySum.buffer,
        bucketLatencySumSqBuffer: bucketLatencySumSq.buffer,
        bucketLatencyMinBuffer: bucketLatencyMin.buffer,
        bucketLatencyMaxBuffer: bucketLatencyMax.buffer,
      },
      [
        bucketHistograms.buffer,
        bucketRequests.buffer,
        bucketBytes.buffer,
        bucketErrors.buffer,
        bucketLatencySum.buffer,
        bucketLatencySumSq.buffer,
        bucketLatencyMin.buffer,
        bucketLatencyMax.buffer,
      ],
    );
  }

  const timer = setTimeout(() => {
    finishWorker();
  }, durationMs);

  for (let c = 0; c < connections; c++) {
    let reqStart = 0;
    let awaitingHeader = true;
    let expectedTotalLen = 0;
    let statusOk = true;
    let accBuf = Buffer.alloc(0);

    const socket = new net.Socket();
    socket.setNoDelay(true);
    sockets.push(socket);

    const sendNext = () => {
      if (!active || performance.now() >= deadline) {
        socket.end();
        return;
      }
      awaitingHeader = true;
      expectedTotalLen = 0;
      reqStart = performance.now();
      socket.write(requestBuffer);
    };

    socket.connect(port, host, () => {
      sendNext();
    });

    socket.on("data", (chunk) => {
      if (!active) return;

      accBuf =
        accBuf.byteLength === 0 ? chunk : Buffer.concat([accBuf, chunk]);

      while (accBuf.byteLength > 0) {
        if (awaitingHeader) {
          const headerEndIdx = accBuf.indexOf(CRLF_CRLF);
          if (headerEndIdx === -1) {
            break;
          }

          const headerStr = accBuf.subarray(0, headerEndIdx).toString("latin1");
          statusOk = headerStr.startsWith("HTTP/1.1 200");

          const clMatch = CONTENT_LENGTH_MATCH.exec(headerStr);
          const contentLen = clMatch ? Number.parseInt(clMatch[1], 10) : 0;
          expectedTotalLen = headerEndIdx + 4 + contentLen;
          awaitingHeader = false;
        }

        if (accBuf.byteLength < expectedTotalLen) {
          break;
        }

        const now = performance.now();
        const latencyMs = now - reqStart;
        const bIdx = resolveBucketIndex(now);

        totalBytes += expectedTotalLen;
        bucketBytes[bIdx] += expectedTotalLen;

        if (statusOk) {
          totalRequests++;
          bucketRequests[bIdx]++;
          const hIdx = latencyMsToBucketIndex(latencyMs);
          bucketHistograms[bIdx * HISTOGRAM_BUCKET_COUNT + hIdx]++;
          bucketLatencySum[bIdx] += latencyMs;
          bucketLatencySumSq[bIdx] += latencyMs * latencyMs;
          if (latencyMs < bucketLatencyMin[bIdx]) {
            bucketLatencyMin[bIdx] = latencyMs;
          }
          if (latencyMs > bucketLatencyMax[bIdx]) {
            bucketLatencyMax[bIdx] = latencyMs;
          }
        } else {
          errors++;
          bucketErrors[bIdx]++;
        }

        if (accBuf.byteLength === expectedTotalLen) {
          accBuf = Buffer.alloc(0);
        } else {
          accBuf = accBuf.subarray(expectedTotalLen);
        }

        sendNext();
      }
    });

    socket.on("error", () => {
      if (!active) return;
      errors++;
      const bIdx = resolveBucketIndex(performance.now());
      bucketErrors[bIdx]++;
    });

    socket.on("close", () => {
      closedSockets++;
      if (closedSockets >= connections && !active) {
        clearTimeout(timer);
        finishWorker();
      }
    });
  }
}

/**
 * Spustí vícevláknový HTTP zátěžový test a vrátí souhrnné metriky (RPS, MB/s, p50, p95, p99)
 * i kompletní časovou řadu po 1s intervalech (`timeSeries`) včetně sekundových histogramů latencí.
 */
export async function runBuiltinHttpLoad({
  url,
  method = "GET",
  body = null,
  connections = 50,
  durationSec = 45,
  sampleIntervalSec = 1,
  workers = Math.min(4, Math.max(1, os.cpus().length - 1)),
}) {
  const parsedUrl = new URL(url);
  const host = parsedUrl.hostname;
  const port = Number.parseInt(parsedUrl.port || "80", 10);
  const path = `${parsedUrl.pathname}${parsedUrl.search}`;
  const durationMs = durationSec * 1000;
  const sampleIntervalMs = sampleIntervalSec * 1000;
  const numBuckets = Math.max(1, Math.ceil(durationMs / sampleIntervalMs));

  const actualWorkers = Math.min(workers, connections);
  const baseConns = Math.floor(connections / actualWorkers);
  const extraConns = connections % actualWorkers;

  const workerFile = fileURLToPath(import.meta.url);
  const startWall = performance.now();

  const workerPromises = Array.from({ length: actualWorkers }, (_, idx) => {
    const workerConns = baseConns + (idx < extraConns ? 1 : 0);
    return new Promise((resolve, reject) => {
      const worker = new Worker(workerFile, {
        workerData: {
          host,
          port,
          method,
          path,
          body,
          connections: workerConns,
          durationMs,
          sampleIntervalMs,
          numBuckets,
        },
      });
      worker.on("message", resolve);
      worker.on("error", reject);
    });
  });

  const results = await Promise.all(workerPromises);
  const elapsedMsTotal = performance.now() - startWall;
  const elapsedSec = elapsedMsTotal / 1000;

  let totalRequests = 0;
  let totalBytes = 0;
  let totalErrors = 0;

  const aggBucketHistograms = new Uint32Array(
    numBuckets * HISTOGRAM_BUCKET_COUNT,
  );
  const overallHistogram = new Uint32Array(HISTOGRAM_BUCKET_COUNT);
  const aggBucketRequests = new Uint32Array(numBuckets);
  const aggBucketBytes = new Float64Array(numBuckets);
  const aggBucketErrors = new Uint32Array(numBuckets);
  const aggBucketSum = new Float64Array(numBuckets);
  const aggBucketSumSq = new Float64Array(numBuckets);
  const aggBucketMin = new Float64Array(numBuckets).fill(
    Number.POSITIVE_INFINITY,
  );
  const aggBucketMax = new Float64Array(numBuckets);

  let overallSum = 0;
  let overallSumSq = 0;
  let overallMin = Number.POSITIVE_INFINITY;
  let overallMax = 0;

  for (const r of results) {
    totalRequests += r.totalRequests;
    totalBytes += r.totalBytes;
    totalErrors += r.errors;

    const wHist = new Uint32Array(
      r.bucketHistogramsBuffer,
      0,
      numBuckets * HISTOGRAM_BUCKET_COUNT,
    );
    const wReq = new Uint32Array(r.bucketRequestsBuffer, 0, numBuckets);
    const wBytes = new Float64Array(r.bucketBytesBuffer, 0, numBuckets);
    const wErr = new Uint32Array(r.bucketErrorsBuffer, 0, numBuckets);
    const wSum = new Float64Array(r.bucketLatencySumBuffer, 0, numBuckets);
    const wSumSq = new Float64Array(r.bucketLatencySumSqBuffer, 0, numBuckets);
    const wMin = new Float64Array(r.bucketLatencyMinBuffer, 0, numBuckets);
    const wMax = new Float64Array(r.bucketLatencyMaxBuffer, 0, numBuckets);

    for (let b = 0; b < numBuckets; b++) {
      aggBucketRequests[b] += wReq[b];
      aggBucketBytes[b] += wBytes[b];
      aggBucketErrors[b] += wErr[b];
      aggBucketSum[b] += wSum[b];
      aggBucketSumSq[b] += wSumSq[b];
      overallSum += wSum[b];
      overallSumSq += wSumSq[b];

      if (wMin[b] < aggBucketMin[b]) aggBucketMin[b] = wMin[b];
      if (wMax[b] > aggBucketMax[b]) aggBucketMax[b] = wMax[b];
      if (wMin[b] < overallMin) overallMin = wMin[b];
      if (wMax[b] > overallMax) overallMax = wMax[b];

      const rowOffset = b * HISTOGRAM_BUCKET_COUNT;
      for (let h = 0; h < HISTOGRAM_BUCKET_COUNT; h++) {
        const c = wHist[rowOffset + h];
        if (c > 0) {
          aggBucketHistograms[rowOffset + h] += c;
          overallHistogram[h] += c;
        }
      }
    }
  }

  const overallLatency = summarizeLatencyHistogram(overallHistogram, {
    count: totalRequests,
    sum: overallSum,
    sumSq: overallSumSq,
    min: overallMin,
    max: overallMax,
  });

  const timeSeries = new Array(numBuckets);
  for (let b = 0; b < numBuckets; b++) {
    const rowOffset = b * HISTOGRAM_BUCKET_COUNT;
    const reqs = aggBucketRequests[b];
    const bytes = aggBucketBytes[b];
    const errs = aggBucketErrors[b];
    const bSum = aggBucketSum[b];
    const bSumSq = aggBucketSumSq[b];
    const bMin = aggBucketMin[b];
    const bMax = aggBucketMax[b];

    const latStats = summarizeLatencyHistogram(aggBucketHistograms, {
      count: reqs,
      sum: bSum,
      sumSq: bSumSq,
      min: bMin,
      max: bMax,
      startOffset: rowOffset,
    });

    const startSec = b * sampleIntervalSec;
    const nominalEndSec = (b + 1) * sampleIntervalSec;
    const effectiveEndSec =
      b === numBuckets - 1
        ? Math.max(startSec + 0.001, elapsedSec)
        : nominalEndSec;
    const spanSec = Math.max(0.001, effectiveEndSec - startSec);

    timeSeries[b] = {
      second: b + 1,
      elapsedSinceStartMs: round(effectiveEndSec * 1000, 3),
      requests: reqs,
      rps: round(reqs / spanSec, 2),
      bytes,
      throughputMBps: round(bytesToMB(bytes) / spanSec, 3),
      errors: errs,
      timeouts: 0,
      latencyMinMs: latStats.min,
      latencyP50Ms: latStats.p50,
      latencyP95Ms: latStats.p95,
      latencyP99Ms: latStats.p99,
      latencyMaxMs: latStats.max,
      latencyMeanMs: latStats.mean,
      latencyStdDevMs: latStats.stdDev,
      latencySumMs: round(bSum, 6),
      latencySumSqMs2: round(bSumSq, 6),
      latencyHistogram: encodeSparseLatencyHistogram(
        aggBucketHistograms,
        rowOffset,
        HISTOGRAM_BUCKET_COUNT,
      ),
    };
  }

  return {
    tool: "builtin-net-keepalive",
    durationSec: round(elapsedSec, 3),
    sampleIntervalSec,
    connections,
    workers: actualWorkers,
    totalRequests,
    rps: round(totalRequests / elapsedSec, 2),
    totalBytes,
    throughputMBps: round(bytesToMB(totalBytes) / elapsedSec, 3),
    errors: totalErrors,
    timeouts: 0,
    latency: overallLatency,
    latencyHistogramSchema: LATENCY_HISTOGRAM_SCHEMA,
    timeSeries,
  };
}

// Pokud je skript spuštěn jako worker vlákno
if (!isMainThread && workerData) {
  runWorkerThread(workerData);
}

// Pokud je skript spuštěn přímo z příkazové řádky jako samostatný proces
if (
  isMainThread &&
  process.argv[1] &&
  pathEndsWithLoadClient(process.argv[1])
) {
  const args = process.argv.slice(2);
  const getArg = (prefix, fallback) => {
    const found = args.find((a) => a.startsWith(`${prefix}=`));
    return found ? found.slice(prefix.length + 1) : fallback;
  };

  const url = getArg("--url", "http://127.0.0.1:3000/plaintext");
  const method = getArg("--method", "GET").toUpperCase();
  const connections = Number.parseInt(getArg("--connections", "50"), 10);
  const durationSec = Number.parseFloat(getArg("--duration", "45"));
  const sampleIntervalSec = Number.parseFloat(
    getArg("--sample-interval", "1"),
  );
  const body = getArg("--body", null);

  runBuiltinHttpLoad({
    url,
    method,
    body,
    connections,
    durationSec,
    sampleIntervalSec,
  })
    .then((result) => {
      console.log(JSON.stringify(result));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

function pathEndsWithLoadClient(p) {
  return p.replace(/\\/g, "/").endsWith("core/http-load-client.js");
}
