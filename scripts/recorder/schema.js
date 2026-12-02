// SQLite schema and open helper for the R4 recorder (SPEC R4).
// Uses Node's built-in node:sqlite, so there is nothing native to compile.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = 'data/recorder';
export const DB_PATH = path.join(DATA_DIR, 'recorder.db');

// tokens: one row per mint the recorder has seen, with the features known at discovery.
// snapshots: one row per price check of a followed mint. Outcomes (minutes to +50% etc.)
// are computed later by the labeller from these rows; the recorder only records.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS tokens (
  mint TEXT PRIMARY KEY,
  first_seen_ms INTEGER NOT NULL,
  discovery_source TEXT,
  also_seen_in TEXT,
  pool_address TEXT,
  dex_id TEXT,
  gecko_dex_id TEXT,
  pool_created_ms INTEGER,
  reserve_usd REAL,
  fdv_usd REAL,
  has_website INTEGER,
  has_twitter INTEGER,
  has_social INTEGER,
  is_cto INTEGER,
  ends_with_pump INTEGER,
  sol_price_usd REAL,
  sol_change_1h REAL,
  sol_change_24h REAL,
  utc_hour INTEGER,
  feed_gap INTEGER,
  tracked INTEGER NOT NULL,
  drop_reason TEXT,
  status TEXT NOT NULL,          -- watching | dead | done | untracked
  status_reason TEXT,
  entry_price_usd REAL,
  entry_ms INTEGER,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_status ON tokens(status);
CREATE INDEX IF NOT EXISTS tokens_updated ON tokens(updated_ms);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  age_min REAL,
  found INTEGER NOT NULL,        -- 0 = DexScreener returned no pair for this mint
  pair_address TEXT,
  dex_id TEXT,
  price_usd REAL,
  price_native REAL,
  liquidity_usd REAL,
  fdv REAL,
  market_cap REAL,
  vol_m5 REAL,
  vol_h1 REAL,
  vol_h24 REAL,
  chg_m5 REAL,
  chg_h1 REAL,
  chg_h6 REAL,
  chg_h24 REAL,
  m5_no_trades INTEGER,          -- 1 = priceChange.m5 missing: no trades in the last 5 minutes, not broken data
  buys_m5 INTEGER,
  sells_m5 INTEGER,
  buys_h1 INTEGER,
  sells_h1 INTEGER
);
CREATE INDEX IF NOT EXISTS snapshots_mint_ts ON snapshots(mint, ts_ms);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

// Open (and create if needed) a recorder database with sensible settings
export function openDb(dbPath = DB_PATH, { readOnly = false } = {}) {
  if (!readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 10000;');
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(SCHEMA);
  }
  return db;
}

// Run fn inside one transaction; roll back on error
export function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
