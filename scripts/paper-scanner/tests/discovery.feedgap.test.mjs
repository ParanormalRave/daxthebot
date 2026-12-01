import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { runDiscovery } = await import(root + 'discovery.js');
const { createInitialState } = await import(root + 'state.js');
const { config, configHash } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const T0 = Date.UTC(2026, 9, 31, 12, 0, 0);
const row = (mint, createdMs) => ({
  relationships: { base_token: { data: { id: 'solana_' + mint } }, dex: { data: { id: 'pump-fun' } } },
  attributes: { address: 'Pool' + mint, reserve_in_usd: '2000', fdv_usd: '40000', pool_created_at: new Date(createdMs).toISOString() },
});
const page = (rows) => ({ ok: true, data: { data: rows } });
const poll = async (state, pages, nowMs) => {
  const http = {
    geckoNewPools: async (n) => pages[n] ?? { ok: false },
    dexProfiles: async () => ({ ok: true, data: [] }),
  };
  return runDiscovery(state, config, http, { nowFn: () => nowMs, sleepFn: async () => {} });
};
const fresh = () => createInitialState(config, configHash, new Date(T0).toISOString());

let s = fresh();
let r = await poll(s, { 1: page([row('a1', T0 - 10000)]), 2: page([row('a2', T0 - 20000)]), 3: page([row('a3', T0 - 30000)]) }, T0);
check('1 first poll has no previous newest time, so the result is null (unknown), not false', r.feedGapSuspected === null);

s = fresh();
r = await poll(s, { 1: page([row('b1', T0 - 10000)]), 2: page([row('b2', T0 - 20000)]), 3: page([]) }, T0);
check('2 an empty last page is null (unknown) and counts as an empty page', r.feedGapSuspected === null && s.counters.discoveryEmptyPages === 1);

// Poll 1 newest pool = T0-10000. Poll 2 last page (3) oldest = T0+30000. T0+30000 > (T0-10000) - 5000, so a gap IS suspected.
s = fresh();
await poll(s, { 1: page([row('c1', T0 - 10000)]), 2: page([row('c2', T0 - 20000)]), 3: page([row('c3', T0 - 30000)]) }, T0);
r = await poll(s, { 1: page([row('d1', T0 + 50000)]), 2: page([row('d2', T0 + 40000)]), 3: page([row('d3', T0 + 30000)]) }, T0 + 60000);
check('3 every pool on the last page is newer than last time: gap suspected (true)', r.feedGapSuspected === true && s.counters.feedGapSuspected === 1);

// Poll 2 last page oldest = T0-40000, which is older than (T0-10000) - 5000, so we overlap with last time: no gap.
s = fresh();
await poll(s, { 1: page([row('e1', T0 - 10000)]), 2: page([row('e2', T0 - 20000)]), 3: page([row('e3', T0 - 30000)]) }, T0);
r = await poll(s, { 1: page([row('f1', T0 + 5000)]), 2: page([row('f2', T0 - 5000)]), 3: page([row('f3', T0 - 40000)]) }, T0 + 60000);
check('4 the last page still reaches back past last time: no gap (false)', r.feedGapSuspected === false);

// Poll 1 sets the previous newest pool time to T0-10000. In poll 2 pages 1 and 2 have pools, but page 3 succeeded and is EMPTY.
// The old code answers false here (it could not compare, yet said "no gap"). The spec says null.
s = fresh();
await poll(s, { 1: page([row('g1a', T0 - 10000)]), 2: page([row('g2a', T0 - 20000)]), 3: page([row('g3a', T0 - 30000)]) }, T0);
r = await poll(s, { 1: page([row('g1', T0 + 50000)]), 2: page([row('g2', T0 + 40000)]), 3: page([]) }, T0 + 60000);
check('5 a second poll whose last page is empty is null (unknown), not false', r.feedGapSuspected === null && s.counters.discoveryEmptyPages === 1);

console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;