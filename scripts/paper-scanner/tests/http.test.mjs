import assert from 'node:assert';
import { createHttp } from '../http.js';

const config = {
  httpTimeoutMs: 5000,
  backoffOn429Sec: 2,
  solPriceUsdFallback: 150,
  rateLimits: {}
};

// Fake dependencies
let timeMs = 1000000;
const fakeNow = () => timeMs;
const sleepLog = [];
const fakeSleep = async (ms) => {
  sleepLog.push(ms);
  timeMs += ms;
};

// Test 1: Host Allowlist
const http = createHttp(config, { fetchImpl: async () => {}, sleepFn: fakeSleep, nowFn: fakeNow });
assert.throws(() => {
  http.requestJson('https://evil-hacker.com/data');
}, /host/i, 'Must throw on disallowed host');

// Test 2: Retry logic on 5xx
let fetchCalls = 0;
const failingFetch = async (url, options) => {
  fetchCalls++;
  return { ok: false, status: 502, text: async () => 'Bad Gateway', headers: new Map() };
};

const httpRetry = createHttp(config, { fetchImpl: failingFetch, sleepFn: fakeSleep, nowFn: fakeNow });

async function runTests() {
  console.log('Testing 5xx retries...');
  const res = await httpRetry.requestJson('https://api.geckoterminal.com/v2/test');
  
  // Hand-computed expectations:
  // Attempt 1 fails. Attempt 2 fails. Attempt 3 fails. (Max 3 attempts per SPEC).
  assert.strictEqual(fetchCalls, 3, 'Should attempt exactly 3 times on 5xx errors');
  assert.strictEqual(res.ok, false, 'Final result should be ok: false');
  assert.strictEqual(res.status, 502, 'Final status should be 502');
  
  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
