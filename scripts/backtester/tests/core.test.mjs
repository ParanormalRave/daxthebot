// Tests with made-up coins, no database. Run: npm run backtest:test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { findEntryCandidates, simulatePosition, runPortfolio, computeMetrics, applyOverride, solAt, lpFromReport, poolBucket } from '../core.js';

const config = () => JSON.parse(fs.readFileSync('scripts/paper-scanner/config.v1.6.0.json', 'utf8'));
const T0 = Date.parse('2026-12-03T12:00:00Z');
const MIN = 60_000;
const sol = [{ ts: T0 - 60 * MIN, price: 140, chg1h: 0.5, chg24h: -4 }];

// A snapshot that passes every v1.6.0 entry rule, with overrides
const snap = (min, over = {}) => ({
  ts_ms: T0 + min * MIN, found: 1, pair_address: 'PAIR', dex_id: 'raydium', price_usd: 1, liquidity_usd: 30000,
  fdv: 60000, vol_m5: 5000, vol_h1: 40000, chg_m5: 10, chg_h1: 30, buys_m5: 50, sells_m5: 20, ...over,
});
const token = (mint, over = {}) => ({ mint, first_seen_ms: T0, pool_address: 'PAIR', dex_id: 'raydium', pool_created_ms: T0 - 5 * MIN, status_reason: null, ...over });

test('entry filter: passes a good snapshot, rejects a bad one', () => {
  const c = config();
  const snaps = [snap(0), snap(1, { buys_m5: 10 }), snap(2, { dex_id: 'meteora' })];
  assert.deepEqual(findEntryCandidates(token('A'), snaps, sol, c), [0]);
});

test('SOL pause blocks entries when SOL fell more than 1% in the last hour', () => {
  const falling = [{ ts: T0 - MIN, price: 140, chg1h: -2, chg24h: -5 }];
  assert.deepEqual(findEntryCandidates(token('A'), [snap(0)], falling, config()), []);
});

test('rug: liquidity pulled -> RUG, about -95% of the stake', () => {
  const snaps = [snap(0), snap(1, { price_usd: 1.1 }), snap(2, { price_usd: 1.1, liquidity_usd: 50 })];
  const t = simulatePosition(token('A'), snaps, 0, sol, config());
  assert.equal(t.exitReason, 'RUG');
  assert.ok(t.rug);
  assert.ok(t.pnlUsd < -1.6 && t.pnlUsd > -1.8, `pnl ${t.pnlUsd}`);
});

test('hard stop fills at the next recorded price, not at -28%', () => {
  const snaps = [snap(0), snap(1, { price_usd: 0.5 })];
  const t = simulatePosition(token('A'), snaps, 0, sol, config());
  assert.equal(t.exitReason, 'HARD_STOP');
  assert.ok(t.pnlUsd < -0.85, `a 50% gap should lose about half the stake, got ${t.pnlUsd}`);
});

test('TP1 sells 80% at 2x, then the rest exits later; total is a win', () => {
  const snaps = [snap(0), snap(2, { price_usd: 2.2 }), snap(4, { price_usd: 2.4 }), snap(6, { price_usd: 1.5 })];
  const t = simulatePosition(token('A'), snaps, 0, sol, config());
  assert.ok(t.tp1Hit);
  assert.ok(t.pnlUsd > 1, `pnl ${t.pnlUsd}`);
});

test('data runs out on a coin the recorder marked dead -> counted as a rug', () => {
  const snaps = [snap(0), snap(1, { price_usd: 1.05 })];
  const t = simulatePosition(token('A', { status_reason: 'low_liquidity' }), snaps, 0, sol, config());
  assert.equal(t.exitReason, 'RUG');
});

test('portfolio: at most 2 positions at once, one trade per coin', () => {
  const c = config();
  const mk = (mint) => {
    const snaps = [snap(0), snap(1), snap(50, { price_usd: 1.0 })];
    return { token: token(mint), snaps, idxs: [0, 1] };
  };
  const trades = runPortfolio([mk('A'), mk('B'), mk('C')], sol, c);
  assert.equal(trades.length, 2);
  assert.equal(new Set(trades.map((t) => t.mint)).size, 2);
});

test('metrics: profit factor, expectancy, verdict', () => {
  const c = config();
  const tr = (pnl, rug = false) => ({ pnlUsd: pnl, rug, exitReason: rug ? 'RUG' : 'X', dexId: 'raydium', entryTs: T0, solChange24hAtEntry: -4 });
  const trades = [...Array(20).fill(0).map(() => tr(1)), ...Array(10).fill(0).map(() => tr(-1.6, true))];
  const m = computeMetrics(trades, c);
  assert.equal(m.closedTrades, 30);
  assert.equal(m.profitFactor.toFixed(3), (20 / 16).toFixed(3));
  assert.equal(m.verdict, 'FAIL');
  assert.equal(m.byRegime.bear.trades, 30);
});

test('--set changes one setting and refuses unknown keys', () => {
  const c = config();
  applyOverride(c, 'exits.hardStopPercent=-20');
  assert.equal(c.exits.hardStopPercent, -20);
  applyOverride(c, 'entryFilter.tradableDexIds=["pumpswap"]');
  assert.deepEqual(c.entryFilter.tradableDexIds, ['pumpswap']);
  assert.throws(() => applyOverride(c, 'exits.hardStop=-20'), /unknown config key/);
});

test('solAt picks the latest reading at or before the time', () => {
  const s = [{ ts: 1, price: 10 }, { ts: 5, price: 20 }];
  assert.equal(solAt(s, 0), null);
  assert.equal(solAt(s, 4).price, 10);
  assert.equal(solAt(s, 5).price, 20);
});

test('rug speed: liquidity gone between two readings = instant, nothing savable', () => {
  const snaps = [snap(0), snap(1, { price_usd: 1.1 }), snap(2, { price_usd: 1.1, liquidity_usd: 50 })];
  const t = simulatePosition(token('A'), snaps, 0, sol, config());
  assert.equal(t.rugSpeed, 'instant');
  assert.equal(t.rugSavableUsd, 0);
});

test('rug speed: liquidity down 40% first, then gone = slow, part of the stake savable', () => {
  const snaps = [snap(0), snap(1, { price_usd: 0.9, liquidity_usd: 18000 }), snap(3, { price_usd: 0.5, liquidity_usd: 50 })];
  const t = simulatePosition(token('A'), snaps, 0, sol, config());
  assert.equal(t.rugSpeed, 'slow');
  assert.equal(t.rugWarnMinutesBefore, 2);
  assert.ok(t.rugSavableUsd > 1, `savable ${t.rugSavableUsd}`);
  const m = computeMetrics([t], config());
  assert.equal(m.rugSpeed.slow.rugs, 1);
});

test('pool size buckets', () => {
  assert.equal(poolBucket(15000), 'a) under $20k');
  assert.equal(poolBucket(25000), 'b) $20-30k');
  assert.equal(poolBucket(40000), 'c) $30-50k');
  assert.equal(poolBucket(80000), 'd) $50k+');
});

test('LP lock read from a RugCheck report', () => {
  const rep = (pct, risks = []) => ({ markets: [{ pubkey: 'PAIR', lp: { lpLockedPct: pct } }], risks });
  assert.equal(lpFromReport(rep(100), 'PAIR').status, 'locked/burned 90%+');
  assert.equal(lpFromReport(rep(0, [{ name: 'Large Amount of LP Unlocked' }]), 'PAIR').status, 'unlocked');
  assert.equal(lpFromReport(rep(50), 'PAIR').status, 'partly locked');
  assert.equal(lpFromReport({ markets: [{ pubkey: 'PAIR', lp: { lpLocked: 30, lpTotalSupply: 100 } }] }, 'PAIR').lpLockedPct, 30);
  assert.equal(lpFromReport(null, 'PAIR').status, 'no report');
});
