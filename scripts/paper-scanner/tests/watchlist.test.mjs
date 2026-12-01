import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const W = await import(root + 'watchlist.js');
const { createInitialState } = await import(root + 'state.js');
const { config, configHash } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const T0 = Date.UTC(2026, 9, 31, 12, 0, 0);
const MIN = 60000;
const fresh = () => createInitialState(config, configHash, new Date(T0).toISOString());
const pair = (addr, price, createdMs, liq = 20000) => ({ chainId: 'solana', dexId: 'pumpswap', pairAddress: addr, pairCreatedAt: createdMs, priceUsd: String(price), liquidity: { usd: liq }, fdv: 50000, txns: { m5: { buys: 10, sells: 5 } }, baseToken: { address: 'M1' } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rows = [];
const log = (r) => rows.push(r);

let s = fresh();
const e = W.addEntry(s, config, 'M1', 'geckoterminal_new_pools', T0, { launchpadDexId: 'pump-fun' });
check('1 new entry: launchpad_watch, first poll 60 s later, no recent prices, not inactive, security none', e.state === 'launchpad_watch' && e.nextPollAtMs === T0 + 60000 && same(e.recentPrices, []) && e.inactiveAtMs === null && e.security.status === 'none' && e.security.attempts === 0);
W.addEntry(s, config, 'M2', 'geckoterminal_new_pools', T0 + 1000, {});
check('2 nothing is due before the first poll time', W.dueMints(s, config, T0 + 59999).length === 0);
check('3 due mints are sorted by poll time (M1 then M2)', same(W.dueMints(s, config, T0 + 61000), ['M1', 'M2']));
check('4 a limit of 1 returns only the first', same(W.dueMints(s, config, T0 + 61000, 1), ['M1']));
s.watchlist.M2.state = 'in_position';
check('5 an in_position entry is never due', same(W.dueMints(s, config, T0 + 61000), ['M1']));
s.watchlist.M2.state = 'launchpad_watch';
const before = s.watchlist.M1.nextPollAtMs;
let cands = W.updateWatchlist(s, config, T0 + 61000, {}, { logSnapshot: log });
check('6 a mint with no poll result (undefined) is skipped with no side effects', s.watchlist.M1.nextPollAtMs === before && rows.length === 0 && cands.length === 0 && !s.counters.lastError);
cands = W.updateWatchlist(s, config, T0 + 61000, { M1: { failed: true } }, { logSnapshot: log });
check('7 a failed batch only bumps lastError; the poll time is unchanged (retry next tick)', s.watchlist.M1.nextPollAtMs === before && s.counters.lastError === 1 && rows.length === 0);

cands = W.updateWatchlist(s, config, T0 + 60000, { M1: { pairs: [pair('PA', 0.00001, T0 + 30000)] } }, { logSnapshot: log });
const m1 = s.watchlist.M1;
check('8 a tradable pair promotes M1: amm_candidate, delay 1 min, polled again 30 s later', m1.state === 'amm_candidate' && m1.graduationDelayMinutes === 1 && m1.ammPair.pairAddress === 'PA' && m1.nextPollAtMs === T0 + 90000 && cands.length === 1 && cands[0].mint === 'M1');
check('9 first snapshot is offset 1, 0 minutes late, return 0%', rows.length === 1 && rows[0].offsetMinutes === 1 && rows[0].lateByMinutes === 0 && rows[0].forwardReturnFromDiscoveryPct === 0);

rows.length = 0;
W.updateWatchlist(s, config, T0 + 4 * MIN, { M1: { pairs: [pair('PA', 0.000012, T0 + 30000)] } }, { logSnapshot: log });
check('10 catching up at minute 4 logs offsets 2 and 3 once each, 2 and 1 minutes late', rows.length === 2 && rows[0].offsetMinutes === 2 && rows[0].lateByMinutes === 2 && rows[1].offsetMinutes === 3 && rows[1].lateByMinutes === 1);
check('11 forward return is +20% (0.000012 / 0.00001 - 1)', Math.abs(rows[0].forwardReturnFromDiscoveryPct - 20) < 1e-6);
W.updateWatchlist(s, config, T0 + 270000, { M1: { pairs: [pair('PA', 0.000015, T0 + 30000)] } }, { logSnapshot: log });
check('12 recentPrices keeps only the last two prices, oldest first', same(s.watchlist.M1.recentPrices, [0.000012, 0.000015]));

W.updateWatchlist(s, config, T0 + 61000, { M2: { pairs: [pair('PB', 0.00002, T0 + 30000)] } }, { logSnapshot: log });
check('13 no launchpad dex id means no graduation delay is recorded', s.watchlist.M2.state === 'amm_candidate' && s.watchlist.M2.graduationDelayMinutes === null);
W.markInPosition(s, 'M1', T0 + 300000);
check('14 markInPosition moves amm_candidate to in_position', s.watchlist.M1.state === 'in_position');
const throwsType = (fn) => { try { fn(); return false; } catch (err) { return err instanceof TypeError; } };
check('15 markInPosition on a non-candidate throws TypeError', throwsType(() => W.markInPosition(s, 'M1', T0)));
check('16 markInPosition on a missing mint throws TypeError', throwsType(() => W.markInPosition(s, 'NOPE', T0)));
check('17 markClosed on an entry that is not in_position throws TypeError', throwsType(() => W.markClosed(s, 'M2', T0)));

rows.length = 0;
const out = W.recordSnapshots(s, config, 'M1', pair('PA', 0.00002, T0 + 30000), T0 + 5 * MIN, log);
check('18 recordSnapshots logs the due offset 5 and updates the max price', out.length === 1 && rows.length === 1 && rows[0].offsetMinutes === 5 && s.watchlist.M1.maxPrice === 0.00002);

W.markClosed(s, 'M1', T0 + 10 * MIN);
check('19 markClosed sets closed and inactiveAtMs', s.watchlist.M1.state === 'closed' && s.watchlist.M1.inactiveAtMs === T0 + 10 * MIN);
const SIX_H = 6 * 60 * MIN;
check('20 nothing is pruned one millisecond before 6 hours', W.pruneInactive(s, T0 + 10 * MIN + SIX_H - 1).length === 0 && !!s.watchlist.M1);
const gone = W.pruneInactive(s, T0 + 10 * MIN + SIX_H);
check('21 at 6 hours the closed entry comes back as an entry_final row and is deleted', gone.length === 1 && gone[0].event === 'entry_final' && gone[0].mint === 'M1' && gone[0].state === 'closed' && !s.watchlist.M1);

s = fresh();
W.addEntry(s, config, 'X1', 'geckoterminal_new_pools', T0, { launchpadDexId: 'pump-fun' });
const late = T0 + 181 * MIN;
W.updateWatchlist(s, config, late, { X1: { pairs: [] } }, { logSnapshot: () => {} });
check('22 a launchpad entry older than 180 minutes with no tradable pair expires', s.watchlist.X1.state === 'expired' && s.watchlist.X1.dropReason === 'droppedTtlExpired' && s.watchlist.X1.inactiveAtMs === late && s.counters.droppedTtlExpired === 1);

const resp = { ok: true, status: 200, data: [pair('PA', 0.1, T0), { ...pair('PB', 0.2, T0), baseToken: { address: 'M9' } }] };
const g = W.groupPairsByMint(['M1', 'M9', 'M7'], resp);
check('23 pairs are grouped by exact mint; a mint with no pairs gets an empty list', g.M1.pairs.length === 1 && g.M9.pairs.length === 1 && g.M7.pairs.length === 0);
check('24 a failed response gives failed:true for every requested mint', W.groupPairsByMint(['M1', 'M9'], { ok: false, status: 429, data: null, error: 'HTTP_429' }).M9.failed === true);
check('25 mint matching is case-sensitive', W.groupPairsByMint(['m1'], resp).m1.pairs.length === 0);
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
