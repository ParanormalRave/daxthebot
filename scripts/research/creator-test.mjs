// Phase 3 research: do creator history and early buyers separate rugs from good trades?
// Time-aware: only launches at least 24 h before entry, only earlier coins whose exit came before entry.
// Run: node --disable-warning=ExperimentalWarning scripts/research/creator-test.mjs <trades.csv> <wallets.db> <outcome trades.csv ...>
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [judgeFile, dbFile, ...outcomeFiles] = process.argv.slice(2);
const DAY = 86_400_000;
const HELD_OUT_FROM = Date.UTC(2026, 11, 8);
const readCsv = (f) => {
  const [header, ...lines] = fs.readFileSync(f, 'utf8').trim().split('\n');
  const cols = header.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])))
    .map((t) => ({ ...t, entryMs: Date.parse(t.entry_utc), exitMs: Date.parse(t.exit_utc), pnl: Number(t.pnl_usd), rug: t.rug === '1' }))
    .filter((t) => t.entryMs < HELD_OUT_FROM);
};
const trades = readCsv(judgeFile);

// Outcome of every coin we ever traded in a backtest: rugged or not, and when that was known (exit time)
const outcome = new Map();
for (const f of outcomeFiles) for (const t of readCsv(f)) {
  const o = outcome.get(t.mint);
  if (!o || t.exitMs < o.exitMs) outcome.set(t.mint, { exitMs: t.exitMs, rug: t.rug, win: t.pnl > 0 && !t.rug });
}
const db = new DatabaseSync(dbFile, { readOnly: true });
const coinQ = db.prepare('SELECT creator, first_tx_ms FROM coins WHERE mint = ?');
const launchQ = db.prepare('SELECT mint, created_ms, liq_now FROM creator_launches WHERE creator = ? AND mint != ? AND created_ms < ?');
const buyerQ = db.prepare('SELECT wallet, is_creator FROM buyers WHERE mint = ? ORDER BY rank');
const coinsOfWallet = db.prepare('SELECT mint FROM buyers WHERE wallet = ?');

for (const t of trades) {
  const c = coinQ.get(t.mint);
  t.creator = c?.creator ?? null;
  if (t.creator) {
    const prior = launchQ.all(t.creator, t.mint, t.entryMs - DAY);
    t.prior = prior.length;
    t.priorDead = prior.filter((l) => l.liq_now == null || l.liq_now < 1000).length;
  }
  const buyers = buyerQ.all(t.mint);
  t.buyers = buyers.length;
  t.devBuy = buyers.some((b) => b.is_creator === 1);
  let rugLinked = 0;
  let winLinked = 0;
  for (const b of buyers) {
    if (b.is_creator === 1) continue;
    const earlier = coinsOfWallet.all(b.wallet).map((r) => r.mint).filter((m) => m !== t.mint)
      .map((m) => outcome.get(m)).filter((o) => o && o.exitMs < t.entryMs);
    if (earlier.some((o) => o.rug)) rugLinked += 1;
    if (earlier.some((o) => o.win)) winLinked += 1;
  }
  t.rugLinked = rugLinked;
  t.winLinked = winLinked;
}
const stats = (list) => {
  const n = list.length;
  const win = list.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const loss = -list.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0);
  const total = list.reduce((s, t) => s + t.pnl, 0);
  return { trades: n, rugsPct: n ? +(100 * list.filter((t) => t.rug).length / n).toFixed(1) : null,
    PF: loss > 0 ? +(win / loss).toFixed(2) : null, perTrade: n ? +(total / n).toFixed(3) : null, pnl: +total.toFixed(2) };
};
const table = (title, keyFn) => {
  const groups = {};
  for (const t of trades) (groups[keyFn(t)] ??= []).push(t);
  console.log(`\n${title}`);
  console.table(Object.fromEntries(Object.entries(groups).sort().map(([k, v]) => [k, stats(v)])));
};

console.log(`trades ${trades.length} | with creator ${trades.filter((t) => t.creator).length} | with buyers ${trades.filter((t) => t.buyers > 0).length} | coins with a known outcome ${outcome.size}`);
console.log('all trades', stats(trades));
table('Creator: launches in the 90 days before (at least 24 h before entry)', (t) =>
  !t.creator ? 'z) unknown' : t.prior === 0 ? 'a) 0 (first coin)' : t.prior === 1 ? 'b) 1' : t.prior <= 4 ? 'c) 2-4' : 'd) 5+');
table('Creator: earlier launches that are dead now (liquidity under $1k or not listed)', (t) =>
  !t.creator || !t.prior ? 'z) no earlier launches' : t.priorDead === t.prior ? 'a) all dead' : t.priorDead > 0 ? 'b) some dead' : 'c) none dead');
table('Dev buy: creator is among the first 20 buyers', (t) => (t.buyers === 0 ? 'z) no buyer data' : t.devBuy ? 'a) yes' : 'b) no'));
table('Early buyers who were early in an earlier RUG (known before entry)', (t) =>
  t.buyers === 0 ? 'z) no buyer data' : t.rugLinked === 0 ? 'a) 0' : t.rugLinked <= 2 ? 'b) 1-2' : 'c) 3+');
table('Early buyers who were early in an earlier WIN (known before entry)', (t) =>
  t.buyers === 0 ? 'z) no buyer data' : t.winLinked === 0 ? 'a) 0' : t.winLinked <= 2 ? 'b) 1-2' : 'c) 3+');
