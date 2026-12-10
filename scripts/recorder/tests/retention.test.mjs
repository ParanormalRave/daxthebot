import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkTimeMs, newestChunkMs, selectPrunable, DAY_MS } from '../retention.js';

const name = (stamp, part = '00') => `week-2026-W49/${stamp}_s1-500.db.gz.part${part}`;
const NOW = Date.UTC(2026, 11, 8, 12, 0);   // Dec 8 12:00 UTC

test('reads the UTC time from a chunk name', () => {
  assert.equal(chunkTimeMs(name('20261202T0605Z')), Date.UTC(2026, 11, 2, 6, 5));
  assert.equal(chunkTimeMs('20261202T0605Z_s1-500.db.gz.part03'), Date.UTC(2026, 11, 2, 6, 5));
});

test('reads the real backup.js stamp, which has seconds', () => {
  assert.equal(chunkTimeMs('week-2026-W49/20261203T000640Z_s1566839-2548145.db.gz.part00'), Date.UTC(2026, 11, 3, 0, 6, 40));
  assert.equal(chunkTimeMs('20261203T220257Z_s4676990-5249559.db.gz.part01'), Date.UTC(2026, 11, 3, 22, 2, 57));
});

test('ignores files that are not chunks', () => {
  assert.equal(chunkTimeMs('laptop-pulled.json'), null);
  assert.equal(chunkTimeMs('week-2026-W49/notes.txt'), null);
  assert.equal(newestChunkMs(['laptop-pulled.json']), null);
});

test('newest chunk time', () => {
  assert.equal(newestChunkMs([name('20261202T0605Z'), name('20261203T1805Z'), 'x.json']), Date.UTC(2026, 11, 3, 18, 5));
});

test('deletes nothing when the laptop has never pulled', () => {
  assert.deepEqual(selectPrunable([name('20261201T0005Z')], null, NOW, 3), []);
});

test('keeps the last KEEP_DAYS days even if the laptop has them', () => {
  const recent = name('20261206T1805Z');        // 1.7 days old
  assert.deepEqual(selectPrunable([recent], NOW, NOW, 3), []);
});

test('deletes old chunks only up to what the laptop pulled', () => {
  const old1 = name('20261202T0005Z');
  const old2 = name('20261203T0005Z', '01');
  const old3 = name('20261204T0005Z');          // old, but newer than the laptop pull
  const recent = name('20261207T0005Z');
  const pulled = Date.UTC(2026, 11, 3, 0, 5);
  assert.deepEqual(selectPrunable([old1, old2, old3, recent, 'laptop-pulled.json'], pulled, NOW, 3), [old1, old2]);
});

test('a bad keepDays falls back to 3 days', () => {
  const twoDaysOld = name('20261206T1200Z');
  assert.deepEqual(selectPrunable([twoDaysOld], NOW, NOW, Number.NaN), []);
  assert.equal(NOW - chunkTimeMs(twoDaysOld), 2 * DAY_MS);
});
