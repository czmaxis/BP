/**
 * Externí vícevláknový HTTP/1.1 keep-alive zátěžový generátor (Load Generator).
 *
 * Spouští se jako samostatný OS proces (mimo proces testovaného HTTP serveru),
 * aby nikdy nesoutěžil s měřeným serverem o Event Loop ani Garbage Collector.
 * Využívá `node:worker_threads` a nízkoúrovňové TCP sockety (`node:net`) s předalokovanými
 * HTTP/1.1 buffery a `TCP_NODELAY`, čímž dosahuje minimální klientské režie a přesného
 * měření rozdělení latencí (p50, p95, p99, průměr, směrodatná odchylka).
 *
 * Zaznamenává rovněž časovou řadu po 1sekundových intervalech (`timeSeries`) od 1. do poslední
 * sekundy běhu bez jediného periodického timeru či alokace na horké cestě (index sekundy se
 * určuje aritmeticky z již odečteného `performance.now()` do předalokovaných typovaných polí
 * a agreguje se až po skončení zátěže).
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
import { bytesToMB, calculatePercentile, round } from "./stats.js";

const CRLF_CRLF = Buffer.from("\r\n\r\n");
const CONTENT_LENGTH_MATCH = /content-length:\s*(\d+)/i;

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
 * Spočítá statistiky latencí nad již seřazeným typovaným polem Float64Array.
 *
 * @param {Float64Array} sortedLatencies
 * @returns {{ min: number, p50: number, p95: number, p99: number, max: number, mean: number, stdDev: number }}
 */
function summarizeSortedLatencies(sortedLatencies) {
  const n = sortedLatencies.length;
  if (n === 0) {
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

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += sortedLatencies[i];
  }
  const mean = sum / n;

  let varianceSum = 0;
  if (n > 1) {
    for (let i = 0; i < n; i++) {
      const diff = sortedLatencies[i] - mean;
      varianceSum += diff * diff;
    }
  }
  const stdDev = n > 1 ? Math.sqrt(varianceSum / (n - 1)) : 0;

  return {
    min: round(sortedLatencies[0], 3),
    p50: round(calculatePercentile(sortedLatencies, 50), 3),
    p95: round(calculatePercentile(sortedLatencies, 95), 3),
    p99: round(calculatePercentile(sortedLatencies, 99), 3),
    max: round(sortedLatencies[n - 1], 3),
    mean: round(mean, 3),
    stdDev: round(stdDev, 3),
  };
}

/**
 * Logika jednoho klientského worker vlákna – spravuje přidělenou sadu TCP keep-alive spojení.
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
    maxSamplesPerWorker = 400000,
  } = cfg;

  const requestBuffer = buildHttpRequestBuffer({
    host,
    port,
    method,
    path,
    body,
  });

  // Předalokovaná typovaná pole pro vzorky latencí a 1s časové přihrádky (nulové GC pauzy během měření)
  const latencies = new Float64Array(maxSamplesPerWorker);
  const sampleBuckets = new Uint16Array(maxSamplesPerWorker);
  const bucketRequests = new Uint32Array(numBuckets);
  const bucketBytes = new Float64Array(numBuckets);
  const bucketErrors = new Uint32Array(numBuckets);

  let sampleCount = 0;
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
    const validSamples = latencies.slice(0, sampleCount);
    const validSampleBuckets = sampleBuckets.slice(0, sampleCount);
    parentPort.postMessage(
      {
        totalRequests,
        totalBytes,
        errors,
        elapsedMs,
        samplesBuffer: validSamples.buffer,
        sampleBucketsBuffer: validSampleBuckets.buffer,
        bucketRequestsBuffer: bucketRequests.buffer,
        bucketBytesBuffer: bucketBytes.buffer,
        bucketErrorsBuffer: bucketErrors.buffer,
        sampleCount,
      },
      [
        validSamples.buffer,
        validSampleBuckets.buffer,
        bucketRequests.buffer,
        bucketBytes.buffer,
        bucketErrors.buffer,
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
          if (sampleCount < maxSamplesPerWorker) {
            latencies[sampleCount] = latencyMs;
            sampleBuckets[sampleCount] = bIdx;
            sampleCount++;
          } else {
            // Deterministický reservoir sampling při překročení kapacity bufferu
            const replaceIdx = totalRequests % maxSamplesPerWorker;
            latencies[replaceIdx] = latencyMs;
            sampleBuckets[replaceIdx] = bIdx;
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
 * i kompletní časovou řadu po 1s intervalech (`timeSeries`) od 1. sekundy běhu pro EDA.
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
  let totalSamples = 0;

  const aggBucketRequests = new Uint32Array(numBuckets);
  const aggBucketBytes = new Float64Array(numBuckets);
  const aggBucketErrors = new Uint32Array(numBuckets);
  const bucketSampleCounts = new Uint32Array(numBuckets);

  for (const r of results) {
    totalRequests += r.totalRequests;
    totalBytes += r.totalBytes;
    totalErrors += r.errors;
    totalSamples += r.sampleCount;

    const wReq = new Uint32Array(r.bucketRequestsBuffer, 0, numBuckets);
    const wBytes = new Float64Array(r.bucketBytesBuffer, 0, numBuckets);
    const wErr = new Uint32Array(r.bucketErrorsBuffer, 0, numBuckets);
    for (let b = 0; b < numBuckets; b++) {
      aggBucketRequests[b] += wReq[b];
      aggBucketBytes[b] += wBytes[b];
      aggBucketErrors[b] += wErr[b];
    }

    const wSampleBuckets = new Uint16Array(
      r.sampleBucketsBuffer,
      0,
      r.sampleCount,
    );
    for (let i = 0; i < r.sampleCount; i++) {
      const b = wSampleBuckets[i];
      if (b < numBuckets) {
        bucketSampleCounts[b]++;
      }
    }
  }

  // Sloučení všech vzorků latence + rozřazení do předalokovaných 1s polí pro časovou řadu
  const mergedLatencies = new Float64Array(totalSamples);
  const perBucketLatencies = Array.from(
    { length: numBuckets },
    (_, b) => new Float64Array(bucketSampleCounts[b]),
  );
  const perBucketWriteOffsets = new Uint32Array(numBuckets);

  let offset = 0;
  for (const r of results) {
    const view = new Float64Array(r.samplesBuffer, 0, r.sampleCount);
    const bucketView = new Uint16Array(
      r.sampleBucketsBuffer,
      0,
      r.sampleCount,
    );
    mergedLatencies.set(view, offset);
    offset += r.sampleCount;

    for (let i = 0; i < r.sampleCount; i++) {
      const b = bucketView[i];
      if (b < numBuckets) {
        perBucketLatencies[b][perBucketWriteOffsets[b]++] = view[i];
      }
    }
  }

  mergedLatencies.sort();
  const overallLatency = summarizeSortedLatencies(mergedLatencies);

  const timeSeries = new Array(numBuckets);
  for (let b = 0; b < numBuckets; b++) {
    const bucketArr = perBucketLatencies[b];
    bucketArr.sort();
    const latStats = summarizeSortedLatencies(bucketArr);

    const startSec = b * sampleIntervalSec;
    const nominalEndSec = (b + 1) * sampleIntervalSec;
    const effectiveEndSec =
      b === numBuckets - 1 ? Math.max(startSec + 0.001, elapsedSec) : nominalEndSec;
    const spanSec = Math.max(0.001, effectiveEndSec - startSec);

    const reqs = aggBucketRequests[b];
    const bytes = aggBucketBytes[b];
    const errs = aggBucketErrors[b];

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
