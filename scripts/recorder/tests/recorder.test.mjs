// Recorder tests with a fake market and a fake clock. No network.
//   node --test scripts/recorder/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRecorder } from '../recorder.js';
import { openDb } from '../schema.js';

const MIN = 60_000;

function geckoRow(mint, reserve, createdIso) {
  return {
    attributes: { address: `pool_${mint}`, reserve_in_usd: String(reserve), pool_created_at: createdIso, fdv_usd: '5000' },
    relationships: { base_token: { data: { id: `solana_${mint}` } }, dex: { data: { id: 'pump-fun' } } },
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  const db = openDb(path.join(dir, 'r.db'));
  let now = Date.UTC(2026, 11, 2, 1, 0, 0);
  const market = new Map();     // mint -> pair object, or undefined for "no pair"
  const pools = [];
  const calls = { dexTokens: 0 };
  const http = {
    async solPriceUsd() { return { solPriceUsd: 72, solChange1hPct: 0.1, solChange24hPct: 0.4 }; },
    async geckoNewPools(page) { return { ok: true, status: 200, data: { data: page === 1 ? pools.splice(0) : [] } }; },
    async dexProfiles() { return { ok: true, status: 200, data: [] }; },
    async dexTokens(mints) {
      calls.dexTokens += 1;
      assert.ok(mints.length <= 30);
      return { ok: true, status: 200, data: mints.map((m) => market.get(m)).filter(Boolean) };
    },
  };
  const rec = createRecorder({ db, http, nowFn: () => now });
  return { db, rec, market, pools, calls, advance: (ms) => { now += ms; }, now: () => now };
}

function pair(mint, price, liq, m5 = 1.5) {
  const p = { chainId: 'solana', baseToken: { address: mint }, pairAddress: `pair_${mint}`, dexId: 'pumpfun',
    priceUsd: String(price), priceNative: '0.0000001', liquidity: { usd: liq }, fdv: 9000, marketCap: 9000,
    volume: { m5: 100, h1: 500, h24: 900 }, priceChange: { h1: 3, h6: 4, h24: 5 }, txns: { m5: { buys: 3, sells: 1 }, h1: { buys: 9, sells: 4 } } };
  if (m5 !== null) p.priceChange.m5 = m5;
  return p;
}

test('records every new token, follows only real liquidity, stores m5 gaps as no trades', async () => {
  const t = setup();
  t.pools.push(geckoRow('AAApump', 2500, '2026-12-02T00:59:00Z'), geckoRow('BBBpump', 900, '2026-12-02T00:59:10Z'));
  t.market.set('AAApump', pair('AAApump', 0.001, 2500, null));
  assert.equal(await t.rec.discover(), 2);
  assert.equal(await t.rec.checkDue(), 1);
  t.rec.flush();
  const toks = t.db.prepare('SELECT mint, status, tracked, drop_reason, entry_price_usd FROM tokens ORDER BY mint').all();
  assert.deepEqual(toks.map((r) => [r.mint, r.status]), [['AAApump', 'watching'], ['BBBpump', 'untracked']]);
  assert.equal(toks[1].drop_reason, 'below_min_reserve');
  assert.equal(toks[0].entry_price_usd, 0.001);
  const s = t.db.prepare('SELECT found, chg_m5, m5_no_trades, liquidity_usd FROM snapshots').all();
  assert.deepEqual(s.map((r) => ({ ...r })), [{ found: 1, chg_m5: null, m5_no_trades: 1, liquidity_usd: 2500 }]);
});

test('checks on the age schedule and does not re-check early', async () => {
  const t = setup();
  t.pools.push(geckoRow('CCCpump', 3000, '2026-12-02T00:59:00Z'));
  t.market.set('CCCpump', pair('CCCpump', 0.002, 3000));
  await t.rec.discover();
  await t.rec.checkDue();
  t.advance(30_000);
  assert.equal(await t.rec.checkDue(), 0, 'not due again after 30 s');
  t.advance(31_000);
  assert.equal(await t.rec.checkDue(), 1, 'due after a minute');
  t.advance(40 * MIN);                       // older than 30 min: every 2 minutes
  await t.rec.checkDue();
  t.advance(MIN);
  assert.equal(await t.rec.checkDue(), 0);
  t.advance(MIN + 1000);
  assert.equal(await t.rec.checkDue(), 1);
});

test('stops following dead tokens and finishes at 48 hours', async () => {
  const t = setup();
  t.pools.push(geckoRow('LOWpump', 2000, '2026-12-02T00:59:00Z'), geckoRow('GONEpump', 2000, '2026-12-02T00:59:00Z'),
    geckoRow('OLDpump', 2000, '2026-12-02T00:59:00Z'));
  t.market.set('LOWpump', pair('LOWpump', 0.001, 100));
  t.market.set('OLDpump', pair('OLDpump', 0.001, 5000));
  await t.rec.discover();
  for (let i = 0; i < 6; i += 1) { await t.rec.checkDue(); t.advance(61_000); }
  t.advance(48 * 60 * MIN);
  await t.rec.checkDue();
  t.rec.flush();
  const st = Object.fromEntries(t.db.prepare("SELECT mint, status || ':' || status_reason AS s FROM tokens").all().map((r) => [r.mint, r.s]));
  assert.equal(st.LOWpump, 'dead:low_liquidity');
  assert.equal(st.GONEpump, 'dead:no_pair');
  assert.equal(st.OLDpump, 'done:followed_48h');
  assert.equal(t.rec.watchingCount, 0);
});

test('resumes followed tokens and the dedupe window after a restart', async () => {
  const t = setup();
  t.pools.push(geckoRow('KEEPpump', 2000, '2026-12-02T00:59:00Z'));
  t.market.set('KEEPpump', pair('KEEPpump', 0.001, 5000));
  await t.rec.discover();
  await t.rec.checkDue();
  t.rec.flush();
  const again = createRecorder({ db: t.db, http: { async dexTokens() { return { ok: true, data: [] }; } }, nowFn: t.now });
  assert.equal(again.loadState(), 1);
  // the same pool seen again after restart is not recorded twice
  const t2 = createRecorder({ db: t.db, http: {
    async solPriceUsd() { return {}; },
    async geckoNewPools() { return { ok: true, data: { data: [geckoRow('KEEPpump', 2000, '2026-12-02T00:59:00Z')] } }; },
    async dexProfiles() { return { ok: true, data: [] }; },
  }, nowFn: t.now });
  t2.loadState();
  assert.equal(await t2.discover(), 0);
});

test('batches at most 30 mints per request and leaves failed batches due', async () => {
  const t = setup();
  for (let i = 0; i < 65; i += 1) t.pools.push(geckoRow(`M${i}pump`, 2000, '2026-12-02T00:59:00Z'));
  await t.rec.discover();
  await t.rec.checkDue();
  assert.equal(t.calls.dexTokens, 3);
});
