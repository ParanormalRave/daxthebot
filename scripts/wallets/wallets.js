// Wallet recorder (Helius): for every coin that passed the scanner's filters (the coins with a saved
// RugCheck report), record who created it, which wallet funded the creator, and the first buyers.
// This builds the creator history and the "smart wallet" history for Phase 3.
//
// Credits: about 25-45 Helius calls per coin, only for coins that pass the filters (tens to a few
// hundred a day), well inside the free 1M credits a month. Calls are spaced out (WALLETS_RPS, default 4/s).
//
// Output: data/recorder/wallets.db   tables: coins (one row per coin), buyers (first buyers per coin)
// Start on the VPS:  pm2 start npm --name wallets -- run wallets && pm2 save
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buyersFromTx, funderFromTx, poolOwners } from './parse.js';
import { green, red, yellow, dim } from '../lib/color.js';

const REPORTS = process.env.WALLETS_REPORTS || 'data/paper-scanner/rugcheck_samples.jsonl';
const DB = process.env.WALLETS_DB || 'data/recorder/wallets.db';
const STATUS = path.join(path.dirname(DB), 'wallets-status.txt');
const KEY = process.env.HELIUS_API_KEY || '';
const RPC = process.env.WALLETS_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${KEY}`;
const RPS = Number(process.env.WALLETS_RPS || 4);
const FIRST_TXS = Number(process.env.WALLETS_FIRST_TXS || 30);   // earliest transactions read per coin
const MAX_BUYERS = 20;
const SIG_PAGES = Number(process.env.WALLETS_SIG_PAGES || 10);   // pages of 1000 signatures to walk back for the first trade

const log = (...a) => console.log(dim(new Date().toISOString()), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { calls: 0, coins: 0, errors: 0, startedAt: new Date().toISOString() };

let lastCall = 0;
async function rpc(method, params) {
  const wait = lastCall + 1000 / RPS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  stats.calls += 1;
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (res.status === 429 && attempt < 4) { await sleep(2000 * attempt); continue; }   // rate limited: back off
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }
}

// Oldest signatures of an address (pages back up to `maxPages` x 1000). Returns oldest first.
async function oldestSignatures(address, want, maxPages = SIG_PAGES) {
  let before;
  let all = [];
  for (let p = 0; p < maxPages; p += 1) {
    const page = await rpc('getSignaturesForAddress', [address, { limit: 1000, ...(before ? { before } : {}) }]);
    all = all.concat(page || []);
    if (!page || page.length < 1000) return { sigs: all.reverse().slice(0, want), complete: true };
    before = page[page.length - 1].signature;
  }
  return { sigs: all.reverse().slice(0, want), complete: false };   // too busy: these are not the very first
}

const getTx = (sig) => rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);

function openDb() {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS coins (
      mint TEXT PRIMARY KEY, pair TEXT, creator TEXT, funder TEXT, funder_sol REAL, creator_note TEXT,
      first_tx_ms INTEGER, buyers_found INTEGER, from_very_start INTEGER, checked_ms INTEGER, error TEXT);
    CREATE TABLE IF NOT EXISTS buyers (
      mint TEXT, wallet TEXT, rank INTEGER, ts_ms INTEGER, tokens REAL, sol_spent REAL, is_creator INTEGER,
      PRIMARY KEY (mint, wallet));
    CREATE INDEX IF NOT EXISTS buyers_wallet ON buyers(wallet);
    CREATE INDEX IF NOT EXISTS coins_creator ON coins(creator);
    CREATE INDEX IF NOT EXISTS coins_funder ON coins(funder);`);
  return db;
}

async function recordCoin(db, mint, pair, report) {
  const creator = typeof report?.creator === 'string' ? report.creator : null;
  const exclude = poolOwners(report, pair);
  // 1. First buyers: the coin's earliest transactions, and whose balance went up in each
  const { sigs, complete } = await oldestSignatures(mint, FIRST_TXS);
  const buyers = [];
  const seen = new Set();
  let firstTxMs = null;
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await getTx(s.signature);
    if (!tx) continue;
    const t = tx.blockTime ? tx.blockTime * 1000 : null;
    if (firstTxMs === null && t) firstTxMs = t;
    for (const b of buyersFromTx(tx, mint, exclude)) {
      if (seen.has(b.wallet)) continue;
      seen.add(b.wallet);
      buyers.push({ ...b, ts: t });
      if (buyers.length >= MAX_BUYERS) break;
    }
    if (buyers.length >= MAX_BUYERS) break;
  }
  // 2. Who funded the creator: the creator wallet's first transaction
  let funder = null;
  let funderSol = null;
  let note = null;
  if (creator) {
    const c = await oldestSignatures(creator, 1, 1);
    if (!c.complete) note = 'old or very busy wallet (1000+ transactions)';
    else if (c.sigs[0]) {
      const tx = await getTx(c.sigs[0].signature);
      const f = funderFromTx(tx, creator);
      if (f) { funder = f.funder; funderSol = f.sol; } else note = 'first transaction is not a SOL transfer in';
    }
  }
  db.prepare(`INSERT OR REPLACE INTO coins (mint, pair, creator, funder, funder_sol, creator_note, first_tx_ms, buyers_found, from_very_start, checked_ms, error)
    VALUES (?,?,?,?,?,?,?,?,?,?,NULL)`).run(mint, pair, creator, funder, funderSol, note, firstTxMs, buyers.length, complete ? 1 : 0, Date.now());
  const ins = db.prepare('INSERT OR IGNORE INTO buyers (mint, wallet, rank, ts_ms, tokens, sol_spent, is_creator) VALUES (?,?,?,?,?,?,?)');
  buyers.forEach((b, i) => ins.run(mint, b.wallet, i + 1, b.ts, b.tokens, b.solSpent, b.wallet === creator ? 1 : 0));
  log(`${green('recorded')} ${mint.slice(0, 6)}… buyers ${buyers.length}${complete ? '' : yellow(' (not from the very start)')} | creator ${creator ? creator.slice(0, 6) + '…' : yellow('unknown')} funded by ${funder ? funder.slice(0, 6) + '…' : yellow(note || 'unknown')}`);
}

let offset = 0;
function newReports() {
  if (!fs.existsSync(REPORTS)) return [];
  const size = fs.statSync(REPORTS).size;
  if (size < offset) offset = 0;
  if (size === offset) return [];
  const fd = fs.openSync(REPORTS, 'r');
  const buf = Buffer.alloc(size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  const text = buf.toString('utf8');
  const nl = text.lastIndexOf('\n');
  if (nl < 0) return [];
  offset += Buffer.byteLength(text.slice(0, nl + 1));
  const out = [];
  for (const line of text.slice(0, nl).split('\n')) { try { const e = JSON.parse(line); if (e.mint && e.report) out.push(e); } catch { /* skip */ } }
  return out;
}

function writeStatus(queue) {
  fs.writeFileSync(STATUS, [`generatedAt: ${new Date().toISOString()}`, `startedAt: ${stats.startedAt}`, `coinsRecorded: ${stats.coins}`,
    `queue: ${queue}`, `heliusCalls: ${stats.calls}`, `errors: ${stats.errors}`].join('\n') + '\n');
}

async function main() {
  if (!KEY && !process.env.WALLETS_RPC_URL) throw new Error('HELIUS_API_KEY is missing from .env');
  const db = openDb();
  const done = new Set(db.prepare('SELECT mint FROM coins WHERE error IS NULL').all().map((r) => r.mint));
  log(`${green('wallet recorder started')}: ${done.size} coins already recorded, ${RPS} calls/s, first ${FIRST_TXS} transactions per coin`);
  const queue = [];
  for (;;) {
    for (const e of newReports()) if (!done.has(e.mint) && !queue.some((q) => q.mint === e.mint)) queue.push(e);
    writeStatus(queue.length);
    const next = queue.shift();
    if (!next) { await sleep(15_000); continue; }
    try {
      await recordCoin(db, next.mint, next.pairAddress, next.report);
      done.add(next.mint);
      stats.coins += 1;
    } catch (err) {
      stats.errors += 1;
      log(`${red('failed')} ${next.mint.slice(0, 6)}…: ${err.message}`);
      db.prepare('INSERT OR REPLACE INTO coins (mint, pair, checked_ms, error) VALUES (?,?,?,?)').run(next.mint, next.pairAddress ?? null, Date.now(), String(err.message).slice(0, 300));
      await sleep(5000);
    }
  }
}

main().catch((e) => { console.error('WALLETS FAILED:', e.message); process.exit(1); });
