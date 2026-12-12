// Wallet backfill (Helius + DexScreener): creator, funder and first buyers for every coin in one or
// more backtest trades.csv files, plus each creator's own launch history (last 90 days) and how
// those past coins look now. Fills the gap left by the live wallet recorder (RugCheck coins only).
// Usage: node scripts/wallets/backfill.js <trades.csv> [more trades.csv ...]
import 'dotenv/config';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { buyersFromTx, funderFromTx } from './parse.js';

const KEY = process.env.HELIUS_API_KEY || '';
const RPC = process.env.WALLETS_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${KEY}`;
const DB = process.env.WALLETS_DB || 'data/recorder/wallets.db';
const RPS = Number(process.env.BACKFILL_RPS || 4);
const DAYS_BACK = Number(process.env.BACKFILL_DAYS || 90);
const MAX_HISTORY_TX = Number(process.env.BACKFILL_MAX_HISTORY_TX || 150);
const MAX_CALLS = Number(process.env.BACKFILL_MAX_CALLS || 150000);
const FIRST_TXS = 30;
const MAX_BUYERS = 20;
const keyOf = (k) => (typeof k === 'string' ? k : k?.pubkey);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let calls = 0;

// ---- Part 2: talking to Helius and DexScreener ----
let lastCall = 0;
async function rpc(method, params) {
  if (calls >= MAX_CALLS) throw new Error(`call budget of ${MAX_CALLS} used up: stopping`);
  const wait = lastCall + 1000 / RPS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  calls += 1;
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (res.status === 429 && attempt < 4) { await sleep(2000 * attempt); continue; }
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }
}
const getTx = (sig) => rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);

async function oldestSignatures(address, want, maxPages = 10) {
  let before;
  let all = [];
  for (let p = 0; p < maxPages; p += 1) {
    const page = await rpc('getSignaturesForAddress', [address, { limit: 1000, ...(before ? { before } : {}) }]);
    all = all.concat(page || []);
    if (!page || page.length < 1000) return { sigs: all.reverse().slice(0, want), complete: true };
    before = page[page.length - 1].signature;
  }
  return { sigs: all.reverse().slice(0, want), complete: false };
}

async function dexNow(mints) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    const batch = mints.slice(i, i + 30);
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${batch.join(',')}`);
    if (res.ok) for (const p of await res.json()) {
      const m = p.baseToken?.address;
      const liq = Number(p.liquidity?.usd || 0);
      const prev = out.get(m);
      if (!prev || liq > prev.liq) out.set(m, { liq, fdv: Number(p.fdv || 0), dex: p.dexId });
    }
    await sleep(250);
  }
  return out;
}

// ---- Part 4: the database ----
function openDb() {
  const db = new DatabaseSync(DB);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS coins (
      mint TEXT PRIMARY KEY, pair TEXT, creator TEXT, funder TEXT, funder_sol REAL, creator_note TEXT,
      first_tx_ms INTEGER, buyers_found INTEGER, from_very_start INTEGER, checked_ms INTEGER, error TEXT);
    CREATE TABLE IF NOT EXISTS buyers (
      mint TEXT, wallet TEXT, rank INTEGER, ts_ms INTEGER, tokens REAL, sol_spent REAL, is_creator INTEGER,
      PRIMARY KEY (mint, wallet));
    CREATE TABLE IF NOT EXISTS creator_launches (
      creator TEXT, mint TEXT, created_ms INTEGER, liq_now REAL, fdv_now REAL, dex_now TEXT, checked_ms INTEGER,
      PRIMARY KEY (creator, mint));
    CREATE TABLE IF NOT EXISTS creator_history (
      creator TEXT PRIMARY KEY, launches INTEGER, history_complete INTEGER, until_ms INTEGER, txs_after INTEGER, checked_ms INTEGER);`);
  return db;
}

// ---- Part 3: reading one transaction ----
// A launch = a transaction signed by the creator in which a brand-new mint also signs
// (pump.fun creates every coin with a fresh mint keypair) and appears in the token balances.
function launchedMint(tx, wallet) {
  const keys = tx?.transaction?.message?.accountKeys || [];
  if (keyOf(keys[0]) !== wallet || tx?.meta?.err) return null;
  const pre = new Set((tx.meta.preTokenBalances || []).map((b) => b.mint));
  const signers = new Set(keys.filter((k) => k?.signer).map(keyOf));
  for (const b of tx.meta.postTokenBalances || []) if (signers.has(b.mint) && !pre.has(b.mint)) return b.mint;
  return null;
}

// In the coin's very first transaction, the account that receives the most tokens is the bonding
// curve (the whole supply), not a buyer: leave it out.
function curveOwner(tx, mint) {
  let best = null;
  for (const b of tx?.meta?.postTokenBalances || []) {
    if (b.mint !== mint) continue;
    const amt = Number(b.uiTokenAmount?.uiAmountString || 0);
    if (!best || amt > best.amt) best = { owner: b.owner, amt };
  }
  return best?.owner;
}

// ---- Part 5: one coin ----
async function backfillCoin(db, mint) {
  const { sigs, complete } = await oldestSignatures(mint, FIRST_TXS, 50);
  let creator = null;
  let firstMs = null;
  let exclude = new Set();
  const buyers = [];
  const seen = new Set();
  for (const s of complete ? sigs : []) {
    if (s.err) continue;
    const tx = await getTx(s.signature);
    if (!tx) continue;
    if (firstMs === null) {
      firstMs = tx.blockTime ? tx.blockTime * 1000 : null;
      if (complete) { creator = keyOf(tx.transaction.message.accountKeys[0]); exclude = new Set([curveOwner(tx, mint)]); }
    }
    for (const b of buyersFromTx(tx, mint, exclude)) {
      if (seen.has(b.wallet)) continue;
      seen.add(b.wallet);
      buyers.push({ ...b, ts: tx.blockTime ? tx.blockTime * 1000 : null });
      if (buyers.length >= MAX_BUYERS) break;
    }
    if (buyers.length >= MAX_BUYERS) break;
  }
  let funder = null;
  let funderSol = null;
  if (creator) {
    const c = await oldestSignatures(creator, 1, 1);
    if (c.complete && c.sigs[0]) {
      const f = funderFromTx(await getTx(c.sigs[0].signature), creator);
      if (f) { funder = f.funder; funderSol = f.sol; }
    }
  }
  db.prepare(`INSERT INTO coins (mint, creator, funder, funder_sol, creator_note, first_tx_ms, buyers_found, from_very_start, checked_ms, error)
    VALUES (?,?,?,?,?,?,?,?,?,NULL)
    ON CONFLICT(mint) DO UPDATE SET creator = excluded.creator, funder = excluded.funder, funder_sol = excluded.funder_sol,
      creator_note = excluded.creator_note, first_tx_ms = excluded.first_tx_ms, buyers_found = excluded.buyers_found,
      from_very_start = excluded.from_very_start, checked_ms = excluded.checked_ms, error = NULL`).run(mint, creator, funder, funderSol, 'backfill', firstMs, buyers.length, complete ? 1 : 0, Date.now());
  const ins = db.prepare('INSERT OR IGNORE INTO buyers (mint, wallet, rank, ts_ms, tokens, sol_spent, is_creator) VALUES (?,?,?,?,?,?,?)');
  buyers.forEach((b, i) => ins.run(mint, b.wallet, i + 1, b.ts, b.tokens, b.solSpent, b.wallet === creator ? 1 : 0));
  return { creator, firstMs };
}

// ---- Part 6: one creator's launch history (time-aware: only before the coin's own launch) ----
async function creatorHistory(db, creator, untilMs) {
  const prev = db.prepare('SELECT until_ms FROM creator_history WHERE creator = ?').get(creator);
  if (prev && prev.until_ms >= untilMs) return;
  const untilSec = untilMs / 1000;
  const sinceSec = untilSec - DAYS_BACK * 86400;
  const sigs = [];
  let before;
  let complete = true;
  let skipped = 0;
  for (let page = 0; page < 20; page += 1) {
    const list = await rpc('getSignaturesForAddress', [creator, { limit: 1000, ...(before ? { before } : {}) }]);
    if (!list?.length) break;
    for (const s of list) {
      if (!s.blockTime || s.blockTime > untilSec) { skipped += 1; continue; }
      if (s.blockTime < sinceSec) break;
      if (!s.err) sigs.push(s);
    }
    const last = list[list.length - 1];
    if (list.length < 1000 || (last.blockTime && last.blockTime < sinceSec) || sigs.length >= MAX_HISTORY_TX) break;
    before = last.signature;
  }
  if (sigs.length > MAX_HISTORY_TX) complete = false;
  const launches = [];
  for (const s of sigs.slice(0, MAX_HISTORY_TX)) {
    const m = launchedMint(await getTx(s.signature), creator);
    if (m) launches.push({ mint: m, ms: s.blockTime * 1000 });
  }
  const now = await dexNow(launches.map((l) => l.mint));
  const ins = db.prepare('INSERT OR REPLACE INTO creator_launches (creator, mint, created_ms, liq_now, fdv_now, dex_now, checked_ms) VALUES (?,?,?,?,?,?,?)');
  for (const l of launches) { const d = now.get(l.mint); ins.run(creator, l.mint, l.ms, d?.liq ?? null, d?.fdv ?? null, d?.dex ?? null, Date.now()); }
  db.prepare('INSERT OR REPLACE INTO creator_history (creator, launches, history_complete, until_ms, txs_after, checked_ms) VALUES (?,?,?,?,?,?)')
    .run(creator, launches.length, complete ? 1 : 0, untilMs, skipped, Date.now());
}

// ---- Part 7: main ----
function mintsFrom(files) {
  const mints = new Set();
  for (const f of files) {
    const [header, ...rows] = fs.readFileSync(f, 'utf8').trim().split('\n');
    const col = header.split(',').indexOf('mint');
    for (const r of rows) mints.add(r.split(',')[col]);
  }
  return [...mints];
}

async function main() {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error('give at least one trades.csv');
  if (!KEY && !process.env.WALLETS_RPC_URL) throw new Error('HELIUS_API_KEY is missing from .env');
  const db = openDb();
  const mints = mintsFrom(files);
  const done = new Set(db.prepare("SELECT mint FROM coins WHERE error IS NULL AND creator IS NOT NULL AND creator_note = 'backfill'").all().map((r) => r.mint));
  const todo = mints.filter((m) => !done.has(m));
  log(`coins: ${mints.length} in the csv files, ${done.size} already backfilled, ${todo.length} to do`);
  let n = 0;
  for (const mint of todo) {
    n += 1;
    try {
      const { creator, firstMs } = await backfillCoin(db, mint);
      if (creator && firstMs) await creatorHistory(db, creator, firstMs);
      const h = creator ? db.prepare('SELECT launches, txs_after FROM creator_history WHERE creator = ?').get(creator) : null;
      log(`${n}/${todo.length} ${mint.slice(0, 6)}… creator ${creator ? creator.slice(0, 6) + '…' : 'unknown'} launches before ${h?.launches ?? '-'} | txs after launch ${h?.txs_after ?? '-'} | calls ${calls}`);
    } catch (err) {
      log(`${n}/${todo.length} ${mint.slice(0, 6)}… FAILED: ${err.message}`);
      if (err.message.startsWith('call budget')) break;
      await sleep(3000);
    }
  }
  log(`done: ${calls} Helius calls`);
}

main().catch((e) => { console.error('BACKFILL FAILED:', e.message); process.exit(1); });
