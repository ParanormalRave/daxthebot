// Labeller (SPEC Phase 2): reads the recorder database (read-only) and writes one row of
// outcome labels per tracked token into a separate file, data/recorder/labels.db.
// The recorder keeps running; the labels file is rebuilt from scratch on every run.
//
// Usage (from the project folder):
//   node --disable-warning=ExperimentalWarning scripts/recorder/labeller.js [recorder.db] [labels.db]
//   (or: npm run recorder:label)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULTS, labelToken, regimeOf } from './labels.js';

const SRC = process.argv[2] || 'data/recorder/recorder.db';
const OUT = process.argv[3] || path.join(path.dirname(SRC), 'labels.db');
// Small JSON summary next to labels.db; the Dax /scanner command shows it in Telegram
const SUMMARY = path.join(path.dirname(OUT), 'labels-summary.json');

const LABEL_SCHEMA = `
CREATE TABLE labels (
  mint TEXT PRIMARY KEY,
  first_seen_ms INTEGER, t0_ms INTEGER, p0 REAL, n_snaps INTEGER, last_ms INTEGER, window_complete INTEGER,
  status TEXT, status_reason TEXT,
  dex_id TEXT, reserve_usd REAL, fdv_usd REAL, ends_with_pump INTEGER, has_social INTEGER, is_cto INTEGER,
  discovery_source TEXT, utc_hour INTEGER,
  sol_price_usd REAL, sol_change_1h REAL, sol_change_24h REAL, regime TEXT,
  up50_min REAL, up100_min REAL, up200_min REAL, down28_min REAL, down50_min REAL,
  peak_mult REAL, peak_min REAL, final_mult REAL,
  rugged INTEGER, rug_min REAL, crashed INTEGER, crash_min REAL, liq_dead_at_start INTEGER,
  x2_before_stop INTEGER, dead INTEGER, spikes_dropped INTEGER
);
CREATE INDEX labels_regime ON labels(regime);
CREATE INDEX labels_dex ON labels(dex_id);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`;

const COLS = ['mint', 'first_seen_ms', 't0_ms', 'p0', 'n_snaps', 'last_ms', 'window_complete', 'status', 'status_reason',
  'dex_id', 'reserve_usd', 'fdv_usd', 'ends_with_pump', 'has_social', 'is_cto', 'discovery_source', 'utc_hour',
  'sol_price_usd', 'sol_change_1h', 'sol_change_24h', 'regime',
  'up50_min', 'up100_min', 'up200_min', 'down28_min', 'down50_min', 'peak_mult', 'peak_min', 'final_mult',
  'rugged', 'rug_min', 'crashed', 'crash_min', 'liq_dead_at_start', 'x2_before_stop', 'dead', 'spikes_dropped'];

function main() {
  if (!fs.existsSync(SRC)) throw new Error(`no recorder database at ${SRC}`);
  const started = Date.now();
  const src = new DatabaseSync(SRC, { readOnly: true });
  src.exec('PRAGMA busy_timeout = 10000;');
  const tmp = `${OUT}.tmp`;
  fs.rmSync(tmp, { force: true });
  const out = new DatabaseSync(tmp);
  out.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
  out.exec(LABEL_SCHEMA);

  const tokens = src.prepare(`SELECT mint, first_seen_ms, status, status_reason, dex_id, reserve_usd, fdv_usd, ends_with_pump,
      has_social, is_cto, discovery_source, utc_hour, sol_price_usd, sol_change_1h, sol_change_24h
    FROM tokens WHERE tracked = 1 ORDER BY first_seen_ms`).all();
  const snapQ = src.prepare('SELECT ts_ms, found, price_usd, liquidity_usd FROM snapshots WHERE mint = ? ORDER BY ts_ms');
  const ins = out.prepare(`INSERT INTO labels (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`);

  const nowMs = Date.now();
  let n = 0;
  out.exec('BEGIN');
  for (const t of tokens) {
    const snaps = snapQ.all(t.mint).map((s) => ({ ts: s.ts_ms, found: s.found, price: s.price_usd, liq: s.liquidity_usd }));
    const ended = t.status === 'dead' || t.status === 'done';
    const l = labelToken(snaps, { startMs: t.first_seen_ms, nowMs, ended, statusReason: t.status_reason });
    const row = { ...t, ...l, regime: regimeOf(t.sol_change_24h) };
    ins.run(...COLS.map((c) => (row[c] === undefined ? null : row[c])));
    n += 1;
    if (n % 5000 === 0) {
      out.exec('COMMIT; BEGIN');
      console.log(`${n} / ${tokens.length} tokens labelled`);
    }
  }
  const setMeta = out.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  setMeta.run('generated_at', new Date(nowMs).toISOString());
  setMeta.run('source', path.resolve(SRC));
  setMeta.run('settings', JSON.stringify(DEFAULTS));
  out.exec('COMMIT');
  src.close();

  const summary = printSummary(out);
  out.close();
  fs.renameSync(tmp, OUT);
  summary.generatedAt = new Date(nowMs).toISOString();
  summary.labelledTokens = n;
  fs.writeFileSync(`${SUMMARY}.tmp`, JSON.stringify(summary, null, 2));
  fs.renameSync(`${SUMMARY}.tmp`, SUMMARY);
  console.log(`\nwrote ${n} labels to ${OUT} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

function printSummary(db) {
  const pct = (x) => (x === null ? '-' : `${x.toFixed(1)}%`);
  const q = (where) => db.prepare(`SELECT COUNT(*) AS n,
      100.0 * AVG(up100_min IS NOT NULL) AS x2, 100.0 * AVG(x2_before_stop) AS x2first,
      100.0 * AVG(rugged) AS rug, 100.0 * AVG(crashed) AS crash, 100.0 * AVG(down28_min IS NOT NULL) AS stop28
    FROM labels WHERE p0 IS NOT NULL AND window_complete = 1 ${where}`);
  const line = (name, r) => console.log(`${name.padEnd(24)} ${String(r.n).padStart(7)} ${pct(r.x2).padStart(8)} ${pct(r.x2first).padStart(12)} ${pct(r.rug).padStart(7)} ${pct(r.crash).padStart(7)} ${pct(r.stop28).padStart(8)}`);
  const round = (r) => ({ n: r.n, x2: r.x2 === null ? null : +r.x2.toFixed(1), x2first: r.x2first === null ? null : +r.x2first.toFixed(1),
    rug: r.rug === null ? null : +r.rug.toFixed(1), crash: r.crash === null ? null : +r.crash.toFixed(1), stop28: r.stop28 === null ? null : +r.stop28.toFixed(1) });
  const summary = { all: null, partial: 0, regimes: {}, dexes: {} };
  const all = q('').get();
  summary.all = round(all);
  summary.partial = db.prepare('SELECT COUNT(*) AS n FROM labels WHERE window_complete = 0').get().n;
  console.log(`\ncomplete tokens only (${summary.partial} still being followed are left out)`);
  console.log(`${'group'.padEnd(24)} ${'tokens'.padStart(7)} ${'hit 2x'.padStart(8)} ${'2x b4 -28%'.padStart(12)} ${'rugged'.padStart(7)} ${'crash'.padStart(7)} ${'hit -28'.padStart(8)}`);
  line('all', all);
  for (const g of ['bear', 'flat', 'bull', 'unknown']) {
    const r = q('AND regime = ?').get(g);
    if (r.n > 0) { line(`market: ${g}`, r); summary.regimes[g] = round(r); }
  }
  const dexes = db.prepare(`SELECT COALESCE(dex_id,'?') AS d, COUNT(*) AS n FROM labels
    WHERE p0 IS NOT NULL AND window_complete = 1 GROUP BY 1 ORDER BY n DESC LIMIT 8`).all();
  for (const d of dexes) {
    const r = q(d.d === '?' ? 'AND dex_id IS NULL' : 'AND dex_id = ?').get(...(d.d === '?' ? [] : [d.d]));
    line(`dex: ${d.d}`, r);
    summary.dexes[d.d] = round(r);
  }
  return summary;
}

try {
  main();
} catch (err) {
  console.error('LABELLER FAILED:', err?.message || err);
  process.exit(1);
}
