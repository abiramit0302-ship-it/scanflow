// ScanFlow burst test.
// Sends N scans at the same time through the public API, the same way the web dashboard does,
// then measures how long each one takes and prints a summary for the slides.
//
// Usage: node burst-test.mjs <API_URL> <ZIP_FILE> [N]
// Example: node burst-test.mjs https://xxxx.execute-api.us-east-1.amazonaws.com ~/scan-test/project.zip 10

import { readFile, writeFile } from 'fs/promises';

const [API_URL, ZIP_FILE, N_ARG] = process.argv.slice(2);
const N = Number(N_ARG ?? 10);
const POLL_MS = 2000; // keeps total requests under the API's throttling limit
const TIMEOUT_MS = 5 * 60 * 1000;
const DONE = ['COMPLETED', 'FAILED', 'EXPIRED'];

if (!API_URL || !ZIP_FILE || !(N > 0)) {
  console.error('Usage: node burst-test.mjs <API_URL> <ZIP_FILE> [N]');
  process.exit(1);
}

const api = API_URL.replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let throttled = 0; // how many times API Gateway answered 429 (too many requests)

// Call the API, waiting and retrying if API Gateway throttles us.
async function call(path, options) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(api + path, options);
    if (res.status === 429 && attempt <= 5) {
      throttled++;
      await sleep(500 * attempt);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${options?.method ?? 'GET'} ${path} -> ${res.status} ${body.error ?? ''}`);
    return body;
  }
}

async function runOne(i, zip) {
  const start = Date.now();
  const job = await call('/scans', { method: 'POST' });

  const upload = await fetch(job.uploadUrl, { method: 'PUT', body: zip });
  if (!upload.ok) throw new Error(`upload ${i} -> ${upload.status}`);
  const uploadedAt = Date.now();

  while (Date.now() - start < TIMEOUT_MS) {
    const status = await call('/scans/' + job.jobId);
    if (DONE.includes(status.status)) {
      const queueWaitMs = status.startedAt ? new Date(status.startedAt) - new Date(status.createdAt) : null;
      return {
        i,
        jobId: job.jobId,
        status: status.status,
        endToEndMs: Date.now() - start, // click to result, as a user would feel it
        uploadMs: uploadedAt - start,
        queueWaitMs, // job created -> worker picked it up
        scanMs: status.durationMs ?? null, // the worker's own scan time
        findings: status.summary?.totalVulnerabilities ?? null,
      };
    }
    await sleep(POLL_MS);
  }
  return { i, jobId: job.jobId, status: 'TIMED_OUT', endToEndMs: Date.now() - start };
}

function stats(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return { avg: '-', p50: '-', max: '-' };
  const pick = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return { avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length), p50: pick(0.5), max: v[v.length - 1] };
}

const zip = await readFile(ZIP_FILE);
console.log(`Sending ${N} scans at once to ${api} ...`);
const wallStart = Date.now();

const settled = await Promise.allSettled(Array.from({ length: N }, (_, i) => runOne(i + 1, zip)));
const wallMs = Date.now() - wallStart;

const results = settled.map((s, i) => (s.status === 'fulfilled' ? s.value : { i: i + 1, status: 'ERROR', error: s.reason.message }));
const ok = results.filter((r) => r.status === 'COMPLETED');

console.table(results.map((r) => ({
  '#': r.i, status: r.status, 'end-to-end ms': r.endToEndMs ?? '', 'queue wait ms': r.queueWaitMs ?? '',
  'scan ms': r.scanMs ?? '', findings: r.findings ?? '', error: r.error ?? '',
})));

const e2e = stats(ok.map((r) => r.endToEndMs));
const wait = stats(ok.map((r) => r.queueWaitMs));
const scan = stats(ok.map((r) => r.scanMs));
console.log(`\nCompleted: ${ok.length}/${N}   Not completed: ${N - ok.length}   Throttled (429) retries: ${throttled}`);
console.log(`All ${N} done in: ${(wallMs / 1000).toFixed(1)} s`);
console.log(`End-to-end per scan (ms):   avg ${e2e.avg}   median ${e2e.p50}   max ${e2e.max}`);
console.log(`Queue wait per scan (ms):   avg ${wait.avg}   median ${wait.p50}   max ${wait.max}`);
console.log(`Worker scan time (ms):      avg ${scan.avg}   median ${scan.p50}   max ${scan.max}`);

const file = `burst-results-${N}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
await writeFile(file, JSON.stringify({ api, n: N, wallMs, throttled, results }, null, 2));
console.log(`\nSaved full results to ${file}`);
