// Compare the watcher's first warning with what the paper scanner actually did.
//   node scripts/watcher/report.js
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.WATCH_DIR || 'data/paper-scanner';
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);

const trades = read(path.join(DIR, 'paper_trades.jsonl'));
const events = read(path.join(DIR, 'watcher.jsonl'));
const pos = new Map();
for (const e of trades) {
  const p = pos.get(e.positionId) ?? { pnl: 0 };
  if (e.event === 'entry') { p.cost = e.costBasisUsd; p.entryTs = e.ts; }
  else { p.pnl += Number(e.pnlUsd) || 0; }
  if (e.event === 'exit') { p.exitTs = e.ts; p.reason = e.exitReason; }
  pos.set(e.positionId, p);
}
const closedRows = events.filter((e) => e.event === 'closed');
const skipped = events.filter((e) => e.event === 'skipped');
const groups = new Map();
for (const c of closedRows) {
  const p = pos.get(c.positionId);
  if (!p || !p.cost || !p.exitTs) continue;
  const scannerRet = p.pnl / p.cost;
  const f = c.firstSignal;
  const earlierSec = f ? (Date.parse(p.exitTs) - Date.parse(f.ts)) / 1000 : null;
  const usedSignal = f && earlierSec > 0 && Number.isFinite(f.exitReturn);
  const watcherRet = usedSignal ? f.exitReturn : scannerRet;
  const g = groups.get(p.reason) ?? { n: 0, signalled: 0, earlier: [], scanner: 0, watcher: 0 };
  g.n += 1; g.scanner += scannerRet; g.watcher += watcherRet;
  if (usedSignal) { g.signalled += 1; g.earlier.push(earlierSec); }
  groups.set(p.reason, g);
}
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (x) => `${(100 * x).toFixed(0)}%`.padStart(6);
console.log(`watched and closed: ${closedRows.length} | could not watch: ${skipped.length}`);
console.log('scanner exit      n  warned  median sec earlier  avg scanner  avg if sold at warning');
let tn = 0, ts = 0, tw = 0;
for (const [reason, g] of [...groups].sort()) {
  tn += g.n; ts += g.scanner; tw += g.watcher;
  const med = median(g.earlier);
  console.log(`${String(reason).padEnd(15)} ${String(g.n).padStart(3)} ${String(g.signalled).padStart(7)} ${String(med === null ? '-' : Math.round(med)).padStart(19)} ${pct(g.scanner / g.n).padStart(12)} ${pct(g.watcher / g.n).padStart(24)}`);
}
if (tn) console.log(`${'ALL'.padEnd(15)} ${String(tn).padStart(3)} ${''.padStart(7)} ${''.padStart(19)} ${pct(ts / tn).padStart(12)} ${pct(tw / tn).padStart(24)}`);
console.log('\n"avg if sold at warning" = sell at the first warning that came before the scanner\'s own exit; otherwise keep the scanner\'s result.');
console.log('A warning on a trade that was going to win is a false alarm and lowers the number for that row.');
const reasons = new Map(); for (const s of skipped) reasons.set(s.reason, (reasons.get(s.reason) || 0) + 1);
for (const [r, n] of reasons) console.log(`not watched: ${n} (${r})`);
