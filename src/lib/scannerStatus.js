import fs from 'node:fs';
import path from 'node:path';

const STATUS_FILE = process.env.SCANNER_STATUS_FILE ?? '/home/scanner/dax-scanner/data/paper-scanner/status.txt';
const MAX_AGE_MIN = 5;
// Trades log sits next to status.txt; the labeller summary sits in data/recorder/
const TRADES_FILE = process.env.SCANNER_TRADES_FILE ?? path.join(path.dirname(STATUS_FILE), 'paper_trades.jsonl');
const LABELS_SUMMARY_FILE = process.env.LABELS_SUMMARY_FILE ?? path.join(path.dirname(STATUS_FILE), '..', 'recorder', 'labels-summary.json');

// Read a "key: value" text file into an object; null when missing or unreadable
function readKeyValues(filePath) {
  try {
    const out = {};
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  } catch {
    return null;
  }
}

// Read the scanner status file and add the age of the last update in minutes
export function readScannerStatus() {
  const s = readKeyValues(STATUS_FILE);
  if (!s) return null;
  const ageMin = (Date.now() - Date.parse(s.generatedAt)) / 60000;
  return { ...s, ageMin: Number.isFinite(ageMin) ? ageMin : null };
}

// Win rate etc. from the paper trades log. A trade counts once it has its final exit;
// its result includes any partial take-profit sells. null when the log is missing.
export function readTradeStats(file = TRADES_FILE) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const pos = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const p = pos.get(e.positionId) ?? { pnl: 0, cost: null, closed: false, rug: false };
    if (e.event === 'entry') p.cost = Number(e.costBasisUsd);
    else if (e.event === 'exit' || e.event === 'partial_exit') p.pnl += Number(e.pnlUsd) || 0;
    if (e.event === 'exit') p.closed = true;
    if (e.exitReason === 'RUG') p.rug = true;
    pos.set(e.positionId, p);
  }
  const closed = [...pos.values()].filter((p) => p.closed && p.cost > 0);
  if (closed.length === 0) return { closed: 0 };
  const wins = closed.filter((p) => p.pnl > 0).length;
  const grossWin = closed.filter((p) => p.pnl > 0).reduce((a, p) => a + p.pnl, 0);
  const grossLoss = -closed.filter((p) => p.pnl <= 0).reduce((a, p) => a + p.pnl, 0);
  return {
    closed: closed.length,
    wins,
    winRatePct: (100 * wins) / closed.length,
    rugs: closed.filter((p) => p.rug).length,
    totalPnlUsd: closed.reduce((a, p) => a + p.pnl, 0),
    avgPerTradePct: (100 * closed.reduce((a, p) => a + p.pnl / p.cost, 0)) / closed.length,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
  };
}

// Latest labeller summary (written by scripts/recorder/labeller.js); null when missing
export function readLabelsSummary(file = LABELS_SUMMARY_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '?');

function tradeLines(t) {
  if (!t) return [];
  if (t.closed === 0) return ['', 'Results: no closed trades yet'];
  return [
    '',
    'Results (closed trades)',
    `win rate: ${f1(t.winRatePct)}% (${t.wins} of ${t.closed})`,
    `profit/loss: ${t.totalPnlUsd >= 0 ? '+' : '-'}$${Math.abs(t.totalPnlUsd).toFixed(2)} | avg per trade: ${f1(t.avgPerTradePct)}% of stake`,
    `profit factor: ${t.profitFactor === null ? 'n/a' : t.profitFactor.toFixed(2)} (needs > 1.35) | rugs: ${t.rugs} (${f1((100 * t.rugs) / t.closed)}%)`,
  ];
}

function labelLines(l) {
  if (!l || !l.all) return [];
  const ageH = (Date.now() - Date.parse(l.generatedAt)) / 3_600_000;
  const row = (name, r) => `${name}: ${r.n} coins | 2x before -28%: ${f1(r.x2first)}% | rugged: ${f1(r.rug)}%`;
  const lines = ['', `Market labels (${Number.isFinite(ageH) ? Math.round(ageH) + ' h ago' : 'time unknown'}, finished coins only)`, row('all', l.all)];
  for (const g of ['bear', 'flat', 'bull']) if (l.regimes?.[g]) lines.push(row(g, l.regimes[g]));
  return lines;
}

// Build the short Telegram reply from the scanner status
export function getScannerStatusText() {
  const s = readScannerStatus();
  if (!s) return 'Paper scanner: no status file found. Is it running?';
  const stale = s.status !== 'RUN COMPLETE' && (s.ageMin === null || s.ageMin > MAX_AGE_MIN);
  const pick = (k) => `${k}: ${s[k] ?? 'unknown'}`;
  return [
    'Paper scanner (paper money only)',
    `Last update: ${s.ageMin === null ? 'unknown' : Math.round(s.ageMin) + ' min ago'}${stale ? ' (STALE: scanner may be stopped)' : ''}`,
    pick('version'), pick('status'), pick('cashUsd'), pick('equityUsd'),
    pick('openPositions'), pick('closedTrades'), pick('watchlistSize'),
    pick('apiFailurePercentLast15m'), pick('appendFailures'),
    ...tradeLines(readTradeStats()),
    ...labelLines(readLabelsSummary()),
  ].join('\n');
}
