import test from 'node:test';
import assert from 'node:assert/strict';
import { dropSpikes, findRugTs, labelToken, regimeOf } from '../labels.js';

const MIN = 60_000;
const T = Date.UTC(2026, 11, 3, 0, 0);
// Build snapshots from [minute, price, liquidity]
const S = (rows) => rows.map(([m, price, liq]) => ({ ts: T + m * MIN, found: 1, price, liq }));
const opts = { startMs: T, nowMs: T + 100 * 3_600_000, ended: true };

test('drops a one-reading spike but keeps a real climb', () => {
  const pts = [1, 1.1, 50, 1.2, 1.3].map((price, i) => ({ ts: i, price }));
  assert.deepEqual(dropSpikes(pts).kept.map((p) => p.price), [1, 1.1, 1.2, 1.3]);
  const climb = [1, 2, 4, 8, 16, 32].map((price, i) => ({ ts: i, price }));
  assert.equal(dropSpikes(climb).dropped, 0);
});

test('drops a one-reading dip but keeps a real crash', () => {
  const dip = [1, 1, 0.001, 1, 1].map((price, i) => ({ ts: i, price }));
  assert.deepEqual(dropSpikes(dip).kept.map((p) => p.price), [1, 1, 1, 1]);
  const crash = [1, 1, 0.001, 0.001].map((price, i) => ({ ts: i, price }));
  assert.equal(dropSpikes(crash).dropped, 0);
});

test('an unconfirmed spike on the last reading is dropped', () => {
  const pts = [1, 1, 2653534].map((price, i) => ({ ts: i, price }));
  assert.equal(dropSpikes(pts).dropped, 1);
});

test('rug = liquidity collapse with no comeback; a blip that recovers is not a rug', () => {
  assert.equal(findRugTs([{ ts: 1, liq: 50000 }, { ts: 2, liq: 50 }, { ts: 3, liq: 40 }]), 2);
  assert.equal(findRugTs([{ ts: 1, liq: 50000 }, { ts: 2, liq: 50 }, { ts: 3, liq: 48000 }]), null);
  assert.equal(findRugTs([{ ts: 1, liq: null }, { ts: 2, liq: null }]), null);
});

test('frozen-price rug: price looks fine, liquidity is gone -> rugged, stops hit at rug time', () => {
  const l = labelToken(S([[0, 1, 30000], [1, 1.2, 31000], [2, 1.25, 20], [3, 1.25, 10]]), opts);
  assert.equal(l.rugged, 1);
  assert.equal(l.rug_min, 2);
  assert.equal(l.down28_min, 2);
  assert.equal(l.down50_min, 2);
  assert.equal(l.final_mult, 0);
  assert.equal(l.peak_mult, 1.2);
  assert.equal(l.dead, 1);
});

test('2x before the stop, with minutes to each level', () => {
  const l = labelToken(S([[0, 1, 30000], [5, 1.6, 40000], [10, 2.1, 50000], [20, 3.2, 60000], [30, 0.7, 30000]]), opts);
  assert.equal(l.up50_min, 5);
  assert.equal(l.up100_min, 10);
  assert.equal(l.up200_min, 20);
  assert.equal(l.down28_min, 30);
  assert.equal(l.x2_before_stop, 1);
  assert.equal(l.peak_mult, 3.2);
  assert.equal(l.peak_min, 20);
  assert.equal(l.rugged, 0);
});

test('stop before 2x does not count as 2x-first', () => {
  const l = labelToken(S([[0, 1, 30000], [5, 0.7, 30000], [10, 2.5, 30000]]), opts);
  assert.equal(l.down28_min, 5);
  assert.equal(l.up100_min, 10);
  assert.equal(l.x2_before_stop, 0);
});

test('readings after the 48 h window are ignored; an unfinished token is marked partial', () => {
  const late = labelToken(S([[0, 1, 30000], [49 * 60, 5, 30000]]), opts);
  assert.equal(late.up100_min, null);
  const partial = labelToken(S([[0, 1, 30000]]), { startMs: T, nowMs: T + 3_600_000, ended: false });
  assert.equal(partial.window_complete, 0);
});

test('no usable price -> no labels, no crash', () => {
  const l = labelToken([{ ts: T, found: 0, price: null, liq: null }], opts);
  assert.equal(l.p0, null);
  assert.equal(l.rugged, 0);
});

test('market regime from SOL 24 h change', () => {
  assert.equal(regimeOf(-7.3), 'bear');
  assert.equal(regimeOf(0.5), 'flat');
  assert.equal(regimeOf(4), 'bull');
  assert.equal(regimeOf(null), 'unknown');
});
