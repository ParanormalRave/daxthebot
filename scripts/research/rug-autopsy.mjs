// Phase 3 research: rug autopsy. Compares backtest trades that rugged with the rest,
// on what was known at the moment of entry. Read-only. Tuning days only.
// Run: node --disable-warning=ExperimentalWarning scripts/research/rug-autopsy.mjs <trades.csv> <recorder.db>
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [csvFile, dbFile] = process.argv.slice(2);
const HELD_OUT_FROM = Date.UTC(2026, 11, 8);

const [header, ...lines] = fs.readFileSync(csvFile, 'utf8').trim().split('\n');
const cols = header.split(',');
const trades = lines
  .map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])))
  .map((t) => ({ ...t, entryMs: Date.parse(t.entry_utc), pnl: Number(t.pnl_usd), rug: t.rug === '1' }))
  .filter((t) => t.entryMs < HELD_OUT_FROM);

const db = new DatabaseSync(dbFile, { readOnly: true });
const mints = [...new Set(trades.map((t) => t.mint))];
const snaps = new Map();
const tokens = new Map();
for (let i = 0; i < mints.length; i += 400) {
  const chunk = mints.slice(i, i + 400);
  const qs = chunk.map(() => '?').join(',');
  for (const s of db.prepare(
    `SELECT mint, ts_ms, age_min, price_usd, liquidity_usd, fdv, vol_m5, vol_h1, chg_m5, chg_h1, buys_m5, sells_m5
     FROM snapshots WHERE found = 1 AND mint IN (${qs}) ORDER BY ts_ms`
  ).all(...chunk)) {
    if (!snaps.has(s.mint)) snaps.set(s.mint, []);
    snaps.get(s.mint).push(s);
  }
  for (const k of db.prepare(`SELECT mint, first_seen_ms, ends_with_pump, has_social FROM tokens WHERE mint IN (${qs})`).all(...chunk)) tokens.set(k.mint, k);
}
console.log(`trades ${trades.length}, coins ${mints.length}, coins with snapshots ${snaps.size}`);

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const ratio = (a, b) => (num(a) != null && num(b) ? num(a) / num(b) : null);
for (const t of trades) {
  const list = (snaps.get(t.mint) || []).filter((s) => s.ts_ms <= t.entryMs);
  const at = list.at(-1);
  if (!at) continue;
  const before10 = list.filter((s) => s.ts_ms <= t.entryMs - 10 * 60000).at(-1);
  const lowPrice = Math.min(...list.map((s) => s.price_usd).filter((p) => p > 0));
  const tok = tokens.get(t.mint) || {};
  t.f = {
    age_min: num(at.age_min),
    mins_since_seen: tok.first_seen_ms ? (t.entryMs - tok.first_seen_ms) / 60000 : null,
    liquidity: num(at.liquidity_usd),
    liq_change_10m_pct: before10 && ratio(at.liquidity_usd, before10.liquidity_usd) != null ? (ratio(at.liquidity_usd, before10.liquidity_usd) - 1) * 100 : null,
    runup_pct: at.price_usd > 0 && Number.isFinite(lowPrice) ? (at.price_usd / lowPrice - 1) * 100 : null,
    buys_m5: num(at.buys_m5),
    buy_sell_ratio_m5: at.buys_m5 != null && at.sells_m5 != null ? at.buys_m5 / Math.max(at.sells_m5, 1) : null,
    vol_m5_to_liq: ratio(at.vol_m5, at.liquidity_usd),
    vol_h1_to_liq: ratio(at.vol_h1, at.liquidity_usd),
    fdv_to_liq: ratio(at.fdv, at.liquidity_usd),
    chg_m5: num(at.chg_m5),
    chg_h1: num(at.chg_h1),
    snapshots_before: list.length,
  };
  t.c = { ends_with_pump: tok.ends_with_pump ?? 'unknown', has_social: tok.has_social ?? 'unknown' };
}

const used = trades.filter((t) => t.f);
const rugRate = (l) => ((100 * l.filter((t) => t.rug).length) / l.length).toFixed(1);
const winRate = (l) => ((100 * l.filter((t) => t.pnl > 0).length) / l.length).toFixed(1);
const perTrade = (l) => (l.reduce((a, t) => a + t.pnl, 0) / l.length).toFixed(3);
const fmt = (v) => (Math.abs(v) >= 1000 ? String(Math.round(v)) : String(Number(v.toFixed(2))));
const row = (label, l) => `  ${label}`.padEnd(30) + String(l.length).padStart(7) + `${rugRate(l)}%`.padStart(8) + `${winRate(l)}%`.padStart(8) + perTrade(l).padStart(10);
const CONFIG_KEY = {
  age_min: 'entryFilter.pairAgeMinutes.min / .max',
  buys_m5: 'entryFilter.minBuys5m',
  buy_sell_ratio_m5: 'entryFilter.minBuyToSellRatio5m',
  vol_m5_to_liq: 'entryFilter.volumeUsd.min5m (in $)',
  vol_h1_to_liq: 'entryFilter.minVolume1hToLiquidityRatio',
  fdv_to_liq: 'entryFilter.maxFdvToLiquidityRatio',
  chg_m5: 'entryFilter.priceChangePercent.min5m / .max5m',
  chg_h1: 'entryFilter.priceChangePercent.min1h / .max1h',
};

console.log(`trades with entry data: ${used.length} | tuning days only (before Dec 8)`);
console.log('  group'.padEnd(30) + 'trades'.padStart(7) + 'rug%'.padStart(8) + 'win%'.padStart(8) + '$/trade'.padStart(10));
console.log(row('ALL', used));
for (const key of Object.keys(used[0].f)) {
  const have = used.filter((t) => t.f[key] != null).sort((a, b) => a.f[key] - b.f[key]);
  console.log(`\n${key}   [${CONFIG_KEY[key] ? 'setting: ' + CONFIG_KEY[key] : 'needs code'}]`);
  for (let q = 0; q < 4; q++) {
    const part = have.slice(Math.floor((q * have.length) / 4), Math.floor(((q + 1) * have.length) / 4));
    if (part.length) console.log(row(`Q${q + 1} ${fmt(part[0].f[key])} .. ${fmt(part.at(-1).f[key])}`, part));
  }
}
for (const key of Object.keys(used[0].c)) {
  console.log(`\n${key}`);
  for (const [k, l] of Map.groupBy(used, (t) => String(t.c[key]))) console.log(row(k, l));
}
