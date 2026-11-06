import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { createScanner } = await import(root + 'main.js');
const { createLogger } = await import(root + 'logger.js');
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const near = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= tol;
const MIN = 60000;
const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
let now = T0;
const MINT = 'MintE2E1111111111111111111111111111111111';
const POOL = 'PoolE2E1111111111111111111111111111111111';
const PAIR = 'PairE2E1111111111111111111111111111111111';
const priceAt = (t) => (t < T0 + 8 * MIN ? 0.00001 : t < T0 + 10 * MIN ? 0.000021 : 0.000012);

const { config: realConfig, configHash } = loadConfig();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
const cfg = structuredClone(realConfig);
cfg.paths = {
  stateFile: path.join(dir, 'state.json'),
  tradesLog: path.join(dir, 'trades.jsonl'),
  observationsLog: path.join(dir, 'obs.jsonl'),
  snapshotsLog: path.join(dir, 'snaps.jsonl'),
  rugCheckSamplesLog: path.join(dir, 'rug.jsonl'),
  summaryFile: path.join(dir, 'summary.json'),
};
cfg.protocol.maxTrades = 1;
const reply = (data) => ({ ok: true, status: 200, data, error: null });
let rugCalls = 0;
const report = {
  mintAuthority: null,
  freezeAuthority: null,
  topHolders: Array.from({ length: 10 }, (_, i) => ({ address: 'H' + (i + 1), owner: 'OH' + (i + 1), pct: 2 })),
  markets: [{ pubkey: PAIR, marketType: 'pump_fun_amm', lp: { lpLockedPct: 100 } }],
  rugged: false, score_normalised: 1, totalHolders: 100, graphInsidersDetected: 0,
};
const geckoRow = {
  relationships: { base_token: { data: { id: 'solana_' + MINT } }, dex: { data: { id: 'pump-fun' } } },
  attributes: { address: POOL, reserve_in_usd: '2000', fdv_usd: '30000', pool_created_at: new Date(T0).toISOString() },
};
const pairNow = () => (now < T0 + 2 * MIN
  ? { chainId: 'solana', dexId: 'pumpfun', pairAddress: POOL, baseToken: { address: MINT }, pairCreatedAt: T0, priceUsd: '0.00001' }
  : { chainId: 'solana', dexId: 'pumpswap', pairAddress: PAIR, baseToken: { address: MINT }, pairCreatedAt: T0 + 2 * MIN, priceUsd: String(priceAt(now)), liquidity: { usd: 20000 }, fdv: 50000, volume: { m5: 5000, h1: 30000 }, txns: { m5: { buys: 50, sells: 20 } }, priceChange: { m5: 10, h1: 50 } });
const http = {
  geckoNewPools: async (page) => reply({ data: page === 1 ? [geckoRow] : [] }),
  dexProfiles: async () => reply([]),
  dexTokens: async (mints) => reply(mints.includes(MINT) ? [pairNow()] : []),
  rugCheckReport: async () => { rugCalls += 1; return reply(report); },
  solPriceUsd: async () => ({ solPriceUsd: 200, solChange1hPct: 1.5, solChange24hPct: -2 }),
};
const logger = createLogger(cfg, configHash);
const printed = [];
const make = (extra = {}) => createScanner({ config: cfg, configHash, http, logger, nowFn: () => now, sleepFn: async () => {}, statePath: cfg.paths.stateFile, print: (l) => printed.push(l), ...extra });
const scanner = await make();
let completed = null;
let cashAtEntry = null;
for (let i = 0; i < 400 && completed === null; i++) {
  now += 5000;
  const r = await scanner.runTick();
  const s = scanner.getState();
  if (cashAtEntry === null && Object.keys(s.positions).length === 1) cashAtEntry = s.cashUsd;
  if (r.complete) completed = r;
}
const st = scanner.getState();
const readRows = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const trades = readRows(cfg.paths.tradesLog);
check('1 the run completed by itself with reason MAX_TRADES', completed !== null && completed.reason === 'MAX_TRADES');
check('2 cash right after the entry is the starting cash minus 2.142106 (1.7 + 0.00425 + 0.03 + 0.407856)', near(cashAtEntry, cfg.paper.startingCashUsd - 2.142106));
check('3 trade rows are entry, partial_exit, exit in that order', JSON.stringify(trades.map((r) => r.event)) === JSON.stringify(['entry', 'partial_exit', 'exit']));
check('4 all rows share one positionId built from the mint', new Set(trades.map((r) => r.positionId)).size === 1 && String(trades[0]?.positionId).startsWith(MINT + ':'));
check('5 partial exit is TAKE_PROFIT_1 selling 0.8; final exit is TRAILING_STOP selling 1', trades[1]?.exitReason === 'TAKE_PROFIT_1' && trades[1]?.fraction === 0.8 && trades[2]?.exitReason === 'TRAILING_STOP' && trades[2]?.fraction === 1);
check('6 the entry row carries market context (SOL 200, hour 12) and source details', trades[0]?.solPriceUsd === 200 && trades[0]?.utcHour === 12 && trades[0]?.discoverySource === 'geckoterminal_new_pools' && trades[0]?.dexId === 'pumpswap');
check('7 books balance: 1 closed, rent released once, nothing open, no locked rent', st.closedTrades === 1 && st.ataRentReleaseEvents === 1 && Object.keys(st.positions).length === 0 && near(st.lockedAtaRentUsd, 0, 1e-12));
check('8 cash equals starting cash + realized PnL (rent is never PnL)', near(st.cashUsd, cfg.paper.startingCashUsd + st.realizedPnlUsd));
check('9 the logged fill PnLs add up to realized PnL (6-decimal rounding)', near(trades.slice(1).reduce((s, r) => s + r.pnlUsd, 0), st.realizedPnlUsd, 2e-6));
const entry = st.watchlist[MINT];
check('10 the entry went to closed after graduating', entry?.state === 'closed' && entry?.graduationAtMs != null);
check('11 launchpad id is recorded as written by Gecko (pump-fun)', entry?.launchpadDexId === 'pump-fun');
check('12 graduation delay is about 2 minutes', entry?.graduationDelayMinutes > 1.9 && entry?.graduationDelayMinutes < 3.1);
check('13 RugCheck was called once, passed, and one raw sample was saved', rugCalls === 1 && entry?.security?.status === 'passed' && st.counters.securityChecks === 1 && st.counters.rugCheckRawReportsSaved === 1);
const statusText = fs.readFileSync(path.join(dir, 'status.txt'), 'utf8');
check('14 status.txt says RUN COMPLETE, stopReason MAX_TRADES, 1 closed trade', /status: RUN COMPLETE/.test(statusText) && /stopReason: MAX_TRADES/.test(statusText) && /closedTrades: 1/.test(statusText));
check('15 outbox.txt is exactly NONE', fs.readFileSync(path.join(dir, 'outbox.txt'), 'utf8') === 'NONE');
const summary = fs.existsSync(cfg.paths.summaryFile) ? JSON.parse(fs.readFileSync(cfg.paths.summaryFile, 'utf8')) : { metrics: { exitReasonCounts: {} }, scorecard: {}, funnel: { totals: {} } };
check('16 the summary counts ONE closed trade (positions, not rows) ending in TRAILING_STOP', summary.metrics.closedTrades === 1 && summary.metrics.exitReasonCounts.TRAILING_STOP === 1 && !summary.metrics.exitReasonCounts.TAKE_PROFIT_1);
check('17 verdict is INCONCLUSIVE (1 trade is under the 30 needed) and one position was opened', summary.scorecard.verdict === 'INCONCLUSIVE' && summary.funnel.totals.positionOpened === 1);
const obs = readRows(cfg.paths.observationsLog);
check('18 observation log has a discovery row, candidate_check rows and one passed rugcheck_attempt', obs.some((r) => !r.event && r.mint === MINT && r.tracked === true) && obs.some((r) => r.event === 'candidate_check') && obs.filter((r) => r.event === 'rugcheck_attempt' && r.status === 'passed').length === 1);

await scanner.shutdown();
const again = await make();
check('19 after a restart the saved state is loaded (1 closed trade, nothing open)', again.getState().closedTrades === 1 && Object.keys(again.getState().positions).length === 0);
now += 5000;
const r2 = await again.runTick();
check('20 a restart after completion reports complete on its first tick', r2.complete === true && r2.reason === 'MAX_TRADES');
await again.shutdown();
let threw = false;
try { await make({ configHash: 'a-different-hash' }); } catch { threw = true; }
check('21 a changed config hash without permission refuses to start', threw);
const accepted = await make({ configHash: 'a-different-hash', acceptConfigChange: true });
check('22 with permission the change is recorded and state is kept', accepted.getState().acceptedConfigChanges.length === 1 && accepted.getState().closedTrades === 1);
await accepted.shutdown();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
