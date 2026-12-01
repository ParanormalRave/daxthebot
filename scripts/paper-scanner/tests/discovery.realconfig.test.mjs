import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { runDiscovery } = await import(root + 'discovery.js');
const { createInitialState } = await import(root + 'state.js');
const { config, configHash } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const nowMs = Date.UTC(2026, 9, 31, 12, 0, 0);
const row = (mint, pool, reserve, ageMs) => ({
  relationships: { base_token: { data: { id: 'solana_' + mint } }, dex: { data: { id: 'pump-fun' } } },
  attributes: { address: pool, reserve_in_usd: String(reserve), fdv_usd: '40000', pool_created_at: new Date(nowMs - ageMs).toISOString() },
});
const http = {
  geckoNewPools: async (page) => ({ ok: true, data: { data: page === 1 ? [row('MintSmall', 'PoolSmall', 1000, 60000), row('MintBig', 'PoolBig', 2000, 90000)] : [] } }),
  dexProfiles: async () => ({ ok: true, data: [] }),
};
const state = createInitialState(config, configHash, new Date(nowMs).toISOString());
const res = await runDiscovery(state, config, http, { nowFn: () => nowMs, sleepFn: async () => {} });
const small = res.observations.find((o) => o.mint === 'MintSmall');
const big = res.observations.find((o) => o.mint === 'MintBig');
check('1 a pool under the REAL reserve floor (1500) is not tracked', !!small && small.tracked === false && small.reason === 'below_min_reserve');
check('2 a pool above the floor is tracked', !!big && big.tracked === true);
check('3 the drop counter was bumped once', state.counters.poolsDroppedBelowMinReserve === 1);
const stamps = Object.values(state.dedupe.mints);
check('4 dedupe stores millisecond timestamps (so pruneDedupe can expire them)', stamps.length === 2 && stamps.every((v) => typeof v === 'number'));
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
