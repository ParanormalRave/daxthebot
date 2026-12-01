import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { createInitialState } = await import(root + 'state.js');
const {
  addEntry,
  dueMints,
  updateWatchlist,
  markInPosition,
  markClosed,
  recordSnapshots,
  pruneInactive,
  groupPairsByMint,
} = await import(root + 'watchlist.js');

const { config, configHash } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };

const T0 = Date.UTC(2026, 9, 31, 12, 0, 0);
const state = createInitialState(config, configHash, new Date(T0).toISOString());
const dexId = config.entryFilter.tradableDexIds[0];

const e1 = addEntry(state, config, 'MintLaunch', 'geckoterminal_new_pools', T0, { launchpadDexId: 'pumpfun' });
const e2 = addEntry(state, config, 'MintDirect', 'geckoterminal_new_pools', T0, { launchpadDexId: null });
check('1 addEntry initializes recentPrices and security state', Array.isArray(e1.recentPrices) && e1.security?.status === 'none');

check('2 dueMints empty before first interval', dueMints(state, config, T0 + 1000).length === 0);
const T1 = e1.nextPollAtMs;
check('3 dueMints returns both mints at T1', dueMints(state, config, T1).length === 2);

const failPoll = groupPairsByMint(['MintLaunch'], { ok: false, error: 'HTTP_5XX' });
updateWatchlist(state, config, T1 + 5000, failPoll);
check('4 failed batch leaves nextPollAtMs unchanged and skips undefined mint', e1.nextPollAtMs === T1 && e2.nextPollAtMs === T1);

const T2 = T0 + 120000;
const pairFor = (mint, price) => ({
  chainId: 'solana',
  dexId,
  pairAddress: 'Pair_' + mint,
  baseToken: { address: mint },
  pairCreatedAt: T0 + 60000,
  priceUsd: String(price),
  liquidity: { usd: 10000 },
  fdv: 50000,
  txns: { m5: { buys: 10, sells: 5 } },
});
const snaps = [];
const okPoll = groupPairsByMint(['MintLaunch', 'MintDirect'], {
  ok: true,
  data: [pairFor('MintLaunch', 0.01), pairFor('MintDirect', 0.02)],
});
updateWatchlist(state, config, T2, okPoll, { logSnapshot: (row) => snaps.push(row) });
check('5 graduationDelayMinutes set only when launchpadDexId is present', e1.graduationDelayMinutes === 2 && e2.graduationDelayMinutes === null);
check('6 snapshot rows carry offsetMinutes and lateByMinutes', snaps.some((s) => s.mint === 'MintLaunch' && s.offsetMinutes === 1 && s.lateByMinutes === 1));

const T3 = e1.nextPollAtMs;
updateWatchlist(state, config, T3, groupPairsByMint(['MintLaunch'], { ok: true, data: [pairFor('MintLaunch', 0.015)] }));
check('7 recentPrices holds last 2 positive prices oldest-first', e1.recentPrices.length === 2 && e1.recentPrices[0] === 0.01 && e1.recentPrices[1] === 0.015);

markInPosition(state, 'MintLaunch', T3);
check('8 in_position entry excluded from dueMints', !dueMints(state, config, T3 + 999999).includes('MintLaunch'));
const posSnaps = [];
recordSnapshots(state, config, 'MintLaunch', pairFor('MintLaunch', 0.03), T0 + 6 * 60000, (r) => posSnaps.push(r));
check('9 recordSnapshots logs due offsets while in_position', posSnaps.length > 0);
markClosed(state, 'MintLaunch', T0 + 10 * 60000);
check('10 pruneInactive keeps entry before 6h', pruneInactive(state, T0 + 10 * 60000 + 1000).length === 0);
const finals = pruneInactive(state, T0 + 10 * 60000 + 6 * 3600 * 1000 + 1);
check('11 pruneInactive returns entry_final and deletes from state after 6h', finals.length === 1 && finals[0].event === 'entry_final' && !state.watchlist.MintLaunch);

console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
