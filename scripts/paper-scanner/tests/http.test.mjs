import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { createHttp, createLimiter } = await import(root + 'http.js');
const { config } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const WSOL = 'So11111111111111111111111111111111111111112';
const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => { if (body === undefined) throw new SyntaxError('bad json'); return body; },
});
const rig = (script) => {
  const calls = [];
  const sleeps = [];
  const queue = [...script];
  let now = 0;
  const fetchImpl = async (url) => {
    calls.push(url);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const sleepFn = async (ms) => { sleeps.push(ms); now += ms; };
  const http = createHttp(config, { fetchImpl, sleepFn, nowFn: () => now });
  return { http, calls, sleeps };
};
const threw = (fn) => { try { fn(); return false; } catch { return true; } };
let t = rig([]);
check('1 a host that is not allowed throws', threw(() => t.http.requestJson('https://evil.example.com/x')));
check('2 plain http (not https) throws', threw(() => t.http.requestJson('http://api.dexscreener.com/x')));
check('3 dexTokens rejects 31 mints', threw(() => t.http.dexTokens(Array.from({ length: 31 }, (_, i) => 'M' + i))));

const mints30 = Array.from({ length: 30 }, (_, i) => 'M' + i);
t = rig([reply(200, [])]);
let r = await t.http.dexTokens(mints30);
check('4 dexTokens with 30 mints joins them with commas', r.ok === true && t.calls[0] === config.discovery.dexScreenerPairsBatchUrl + mints30.join(','));
t = rig([reply(200, [])]);
await t.http.dexTokens(['AbC', 'dEf']);
check('5 mint case is preserved in the URL', t.calls[0].endsWith('AbC,dEf'));

t = rig([reply(429, {}, { 'retry-after': '7' }), reply(200, [])]);
r = await t.http.dexTokens(['A']);
check('6 429 with Retry-After 7 waits 7000 ms then succeeds', r.ok === true && t.calls.length === 2 && same(t.sleeps, [7000]));
t = rig([reply(429, {}, { 'retry-after': '3600' }), reply(200, [])]);
await t.http.dexTokens(['A']);
check('7 a huge Retry-After is capped at 60000 ms', same(t.sleeps, [60000]));
t = rig([reply(429, {}), reply(429, {}), reply(429, {})]);
r = await t.http.dexTokens(['A']);
check('8 three 429s without Retry-After wait 20000 ms twice and fail as HTTP_429', same(t.sleeps, [20000, 20000]) && t.calls.length === 3 && r.ok === false && r.status === 429 && r.error === 'HTTP_429');
t = rig([reply(404, {})]);
r = await t.http.dexTokens(['A']);
check('9 a 404 is not retried and is class HTTP_4XX', t.calls.length === 1 && r.ok === false && r.status === 404 && r.error === 'HTTP_4XX');
t = rig([reply(503, {}), reply(503, {}), reply(200, [])]);
r = await t.http.dexTokens(['A']);
check('10a 503 twice then 200: 3 calls, 2000 ms waits, ok', r.ok === true && t.calls.length === 3 && same(t.sleeps, [2000, 2000]));
t = rig([reply(503, {}), reply(503, {}), reply(503, {})]);
r = await t.http.dexTokens(['A']);
check('10b three 503s fail as HTTP_5XX', r.ok === false && r.error === 'HTTP_5XX');
t = rig([new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed')]);
r = await t.http.dexTokens(['A']);
check('11 network errors retry 3 times with 2000 ms waits and are class NETWORK', t.calls.length === 3 && r.error === 'NETWORK' && same(t.sleeps, [2000, 2000]));
const te = new Error('timed out'); te.name = 'TimeoutError';
t = rig([te, te, te]);
r = await t.http.dexTokens(['A']);
check('12 a timeout is class TIMEOUT', r.error === 'TIMEOUT');
t = rig([reply(200, undefined)]);
r = await t.http.dexTokens(['A']);
check('13 an unreadable body is class PARSE and is not retried', t.calls.length === 1 && r.ok === false && r.error === 'PARSE');
const pairs = [
  { chainId: 'solana', baseToken: { address: WSOL }, priceUsd: '150', liquidity: { usd: 100 }, priceChange: { h1: 1, h24: 2 } },
  { chainId: 'solana', baseToken: { address: WSOL }, priceUsd: '200', liquidity: { usd: 500 }, priceChange: { h1: 3, h24: 4 } },
  { chainId: 'solana', baseToken: { address: 'Other' }, priceUsd: '999', liquidity: { usd: 9000 }, priceChange: { h1: 9, h24: 9 } },
];
t = rig([reply(200, pairs)]);
let sp = await t.http.solPriceUsd();
check('14 SOL price comes from the highest-liquidity WSOL pair in an ARRAY response (200, +3%, +4%)', sp.solPriceUsd === 200 && sp.solChange1hPct === 3 && sp.solChange24hPct === 4);
await t.http.solPriceUsd();
check('15 a second SOL price call within 60 s makes no request', t.calls.length === 1);
t = rig([reply(500, {}), reply(500, {}), reply(500, {}), reply(200, pairs)]);
sp = await t.http.solPriceUsd();
check('16 a failed SOL lookup returns the 180 fallback with null changes', sp.solPriceUsd === 180 && sp.solChange1hPct === null && sp.solChange24hPct === null);
const callsAfterFail = t.calls.length;
await t.http.solPriceUsd();
check('17 the failure is cached too: no new request for 60 s', t.calls.length === callsAfterFail);

const clock = () => { let n = 0; const s = []; return { nowFn: () => n, sleepFn: async (ms) => { s.push(ms); n += ms; }, s }; };
let c = clock();
let lim = createLimiter(60, 1000, c);
await lim.acquire(); await lim.acquire();
check('18 a 1000 ms minimum gap makes the second acquire wait exactly 1000 ms', same(c.s, [1000]));
c = clock();
lim = createLimiter(60, 0, c);
for (let i = 0; i < 60; i++) await lim.acquire();
check('19 60 acquires at 60/min need no waiting (full bucket)', c.s.length === 0);
await lim.acquire();
check('20 the 61st waits 1000 ms for one token (60/min is 1 per second)', same(c.s, [1000]));
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
