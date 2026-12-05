// Paper position watcher (runs beside the paper scanner, never trades).
// Follows each open paper position's pool, creator and top holders over a Helius WebSocket and
// logs the first warning sign to data/paper-scanner/watcher.jsonl. Compare with the scanner's
// own exits using: node scripts/watcher/report.js
//
// Needs HELIUS_API_KEY in .env. Start on the VPS with:
//   pm2 start npm --name watcher -- run watcher && pm2 save
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, PositionWatch, accountsToWatch, openPositions, tokenAmount } from './core.js';
import { green, red, yellow, cyan, dim } from '../lib/color.js';

const DIR = process.env.WATCH_DIR || 'data/paper-scanner';
const TRADES = path.join(DIR, 'paper_trades.jsonl');
const REPORTS = path.join(DIR, 'rugcheck_samples.jsonl');
const OUT = path.join(DIR, 'watcher.jsonl');
const STATUS = path.join(DIR, 'watcher-status.txt');
const KEY = process.env.HELIUS_API_KEY || '';
const RPC = process.env.WATCH_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${KEY}`;
const WSS = process.env.WATCH_WSS_URL || `wss://mainnet.helius-rpc.com/?api-key=${KEY}`;
const LOOP_MS = 5000;

const log = (...a) => console.log(dim(new Date().toISOString()), ...a);
const write = (row) => fs.appendFileSync(OUT, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');

const reports = new Map();      // mint -> latest RugCheck report
let reportsOffset = 0;
const watches = new Map();      // positionId -> PositionWatch
const skipped = new Set();      // positionIds we could not watch (logged once)
const stats = { rpcCalls: 0, notifications: 0, signals: 0, reconnects: 0, startedAt: new Date().toISOString() };

// ---------- RugCheck reports (read new lines only) ----------
function readNewReports() {
  if (!fs.existsSync(REPORTS)) return;
  const size = fs.statSync(REPORTS).size;
  if (size < reportsOffset) reportsOffset = 0;               // file was replaced
  if (size === reportsOffset) return;
  const fd = fs.openSync(REPORTS, 'r');
  const buf = Buffer.alloc(size - reportsOffset);
  fs.readSync(fd, buf, 0, buf.length, reportsOffset);
  fs.closeSync(fd);
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return;                                   // wait for a full line
  reportsOffset += Buffer.byteLength(text.slice(0, lastNl + 1));
  for (const line of text.slice(0, lastNl).split('\n')) {
    try { const e = JSON.parse(line); if (e.mint && e.report) reports.set(e.mint, e.report); } catch { /* partial line */ }
  }
}

// ---------- HTTP RPC ----------
async function rpc(method, params) {
  stats.rpcCalls += 1;
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

// ---------- WebSocket with resubscribe ----------
let ws = null;
let nextId = 1;
const pending = new Map();      // request id -> account
const subOf = new Map();        // account -> subscription id
const accountOfSub = new Map(); // subscription id -> account
const wanted = new Map();       // account -> Set(positionId)

function connect() {
  if (ws) return;
  ws = new WebSocket(WSS);
  ws.onopen = () => { log(cyan('websocket open')); for (const acc of wanted.keys()) sendSubscribe(acc); };
  ws.onmessage = (ev) => onMessage(String(ev.data));
  ws.onerror = (e) => log(red('websocket error'), e?.message || e?.type || '');
  ws.onclose = () => {
    log(cyan('websocket closed'));
    ws = null; subOf.clear(); accountOfSub.clear(); pending.clear();
    if (wanted.size > 0) { stats.reconnects += 1; setTimeout(connect, 3000); }
  };
}

function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function sendSubscribe(account) {
  const id = nextId++;
  pending.set(id, account);
  send({ jsonrpc: '2.0', id, method: 'accountSubscribe', params: [account, { encoding: 'jsonParsed', commitment: 'confirmed' }] });
}

function watchAccount(account, positionId) {
  if (!wanted.has(account)) wanted.set(account, new Set());
  wanted.get(account).add(positionId);
  if (!ws) connect(); else if (!subOf.has(account)) sendSubscribe(account);
}

function unwatchAccount(account, positionId) {
  const set = wanted.get(account);
  if (!set) return;
  set.delete(positionId);
  if (set.size > 0) return;
  wanted.delete(account);
  const sub = subOf.get(account);
  if (sub !== undefined) { send({ jsonrpc: '2.0', id: nextId++, method: 'accountUnsubscribe', params: [sub] }); subOf.delete(account); accountOfSub.delete(sub); }
  if (wanted.size === 0 && ws) { ws.close(); }           // nothing to watch: close, use no credits
}

function onMessage(text) {
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (m.id !== undefined && pending.has(m.id)) {
    const acc = pending.get(m.id);
    pending.delete(m.id);
    if (typeof m.result === 'number') { subOf.set(acc, m.result); accountOfSub.set(m.result, acc); }
    else log(red('subscribe failed for'), acc, JSON.stringify(m.error || m).slice(0, 200));
    return;
  }
  if (m.method !== 'accountNotification') return;
  stats.notifications += 1;
  const acc = accountOfSub.get(m.params?.subscription);
  if (!acc) return;
  const amount = tokenAmount(m.params?.result?.value ?? null);
  if (amount === null) return;
  for (const pid of wanted.get(acc) || []) feed(pid, acc, amount);
}

function feed(positionId, account, amount) {
  const w = watches.get(positionId);
  if (!w) return;
  const s = w.update(account, amount, Date.now());
  if (!s) return;
  stats.signals += 1;
  const first = w.signals.length === 1;
  write({ event: 'signal', positionId, mint: w.p.mint, kind: s.kind, account, dropPct: s.dropPct, exitReturn: s.exitReturn, first });
  log(`${first ? red('WOULD SELL') : yellow('signal')} ${s.kind} ${w.p.mint.slice(0, 6)}… drop ${s.dropPct}% exit ${s.exitReturn === null ? '?' : (100 * s.exitReturn).toFixed(0) + '%'}`);
}

// ---------- start / stop watching positions ----------
async function startWatch(pos) {
  if (skipped.has(pos.positionId)) return;
  const report = reports.get(pos.mint);
  const acc = accountsToWatch(report, pos, DEFAULTS);
  if (!acc) {
    if (!skipped.has(pos.positionId)) {
      skipped.add(pos.positionId);
      write({ event: 'skipped', positionId: pos.positionId, mint: pos.mint, reason: report ? 'pool accounts not in report (not a SOL pair?)' : 'no RugCheck report yet' });
    }
    return;
  }
  // RugCheck sometimes gives a vault only as { owner, mint }: look its address up (1 call each)
  for (const side of ['quoteVault', 'baseVault']) {
    if (typeof acc[side] === 'string') continue;
    try {
      const r = await rpc('getTokenAccountsByOwner', [acc[side].owner, { mint: acc[side].mint }, { encoding: 'jsonParsed' }]);
      const best = (r?.value || []).map((x) => ({ a: x.pubkey, n: tokenAmount(x.account) || 0 })).sort((x, y) => y.n - x.n)[0];
      acc[side] = best ? best.a : null;
    } catch (e) { log(red('vault lookup failed'), e.message); acc[side] = null; }
    if (!acc[side]) {
      skipped.add(pos.positionId);
      write({ event: 'skipped', positionId: pos.positionId, mint: pos.mint, reason: 'could not find the pool vault address' });
      return;
    }
  }
  if (acc.creator && !acc.creatorAccount) {
    try {
      const r = await rpc('getTokenAccountsByOwner', [acc.creator, { mint: pos.mint }, { encoding: 'jsonParsed' }]);
      const best = (r?.value || []).map((x) => ({ a: x.pubkey, n: tokenAmount(x.account) || 0 })).sort((x, y) => y.n - x.n)[0];
      if (best && best.n > 0) acc.creatorAccount = best.a;
    } catch (e) { log(yellow('creator lookup failed'), e.message); }
  }
  const w = new PositionWatch(pos, acc, DEFAULTS);
  watches.set(pos.positionId, w);
  const list = [acc.quoteVault, acc.baseVault, acc.creatorAccount, ...acc.holders].filter(Boolean);
  try {
    const r = await rpc('getMultipleAccounts', [list, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    (r?.value || []).forEach((v, i) => { const n = tokenAmount(v); if (n !== null) w.update(list[i], n, Date.now()); });
  } catch (e) { log(red('initial balances failed'), e.message); }
  for (const a of list) watchAccount(a, pos.positionId);
  write({ event: 'watching', positionId: pos.positionId, mint: pos.mint, accounts: list.length, creator: acc.creatorAccount ? 'yes' : 'no', holders: acc.holders.length });
  log(`${green('watching')} ${pos.mint.slice(0, 6)}… (${list.length} accounts)`);
}

function stopWatch(positionId, closedInfo) {
  const w = watches.get(positionId);
  if (!w) return;
  watches.delete(positionId);
  for (const a of [w.a.quoteVault, w.a.baseVault, w.a.creatorAccount, ...w.a.holders].filter(Boolean)) unwatchAccount(a, positionId);
  const first = w.signals[0] || null;
  write({ event: 'closed', positionId, mint: w.p.mint, exitTs: closedInfo?.exitTs ?? null, exitReason: closedInfo?.exitReason ?? null,
    firstSignal: first ? { kind: first.kind, ts: new Date(first.tsMs).toISOString(), exitReturn: first.exitReturn } : null, signals: w.signals.length });
}

// ---------- main loop ----------
async function tick() {
  readNewReports();
  if (!fs.existsSync(TRADES)) return;
  const { open, closed } = openPositions(fs.readFileSync(TRADES, 'utf8').split('\n'));
  for (const [pid, pos] of open) if (!watches.has(pid)) await startWatch(pos);
  for (const pid of [...watches.keys()]) if (!open.has(pid)) stopWatch(pid, closed.get(pid));
}

function writeStatus() {
  const lines = [
    `generatedAt: ${new Date().toISOString()}`, `startedAt: ${stats.startedAt}`,
    `watchingPositions: ${watches.size}`, `subscribedAccounts: ${subOf.size}`, `websocket: ${ws && ws.readyState === 1 ? 'open' : 'closed'}`,
    `notifications: ${stats.notifications}`, `rpcCalls: ${stats.rpcCalls}`, `signals: ${stats.signals}`, `reconnects: ${stats.reconnects}`,
  ];
  fs.writeFileSync(STATUS, lines.join('\n') + '\n');
}

async function main() {
  if (!KEY && !process.env.WATCH_RPC_URL) throw new Error('HELIUS_API_KEY is missing from .env');
  log(`${green('watcher started')}: liquidity drop ${DEFAULTS.liqDropPct}%, creator sell ${DEFAULTS.creatorSellPct}%, holder dump ${DEFAULTS.holderDumpPct}%`);
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (e) { log(red('tick failed'), e.message); } finally { busy = false; }
  }, LOOP_MS);
  setInterval(writeStatus, 30_000);
  await tick();
  writeStatus();
}

main().catch((e) => { console.error('WATCHER FAILED:', e.message); process.exit(1); });
