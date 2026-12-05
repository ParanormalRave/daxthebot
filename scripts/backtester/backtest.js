// Backtester CLI: replays recorder data through a scanner config and prints the same numbers as paper:summarize.
//
//   npm run backtest -- --db ~/dax-backups/recorder-restored.db --from 2026-12-02 --to 2026-12-06
//   npm run backtest -- ... --set exits.hardStopPercent=-20 --name stop20      (one change at a time)
//
// Dec 7-8 are the held-out days for the walk-forward test. The backtester refuses them unless you pass
// --holdout, so they cannot be looked at by accident before Phase 3.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findEntryCandidates, runPortfolio, computeMetrics, applyOverride } from './core.js';

const HOLDOUT_DAYS = (process.env.BACKTEST_HOLDOUT_DAYS || '2026-12-07,2026-12-08').split(',').map((d) => d.trim());
const DAY_MS = 86_400_000;

function parseArgs(argv) {
  const a = { db: 'data/recorder/recorder.db', config: 'scripts/paper-scanner/config.v1.6.0.json', set: [], holdout: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = () => { i += 1; if (i >= argv.length) throw new Error(`${k} needs a value`); return argv[i]; };
    if (k === '--db') a.db = v();
    else if (k === '--config') a.config = v();
    else if (k === '--from') a.from = v();
    else if (k === '--to') a.to = v();
    else if (k === '--set') a.set.push(v());
    else if (k === '--name') a.name = v();
    else if (k === '--holdout') a.holdout = true;
    else throw new Error(`unknown option ${k}`);
  }
  if (!a.from || !a.to) throw new Error('--from and --to are required, e.g. --from 2026-12-02 --to 2026-12-06');
  return a;
}

const dayMs = (d) => {
  const ms = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new Error(`bad date "${d}" (use YYYY-MM-DD)`);
  return ms;
};
const fmt = (x, d = 2) => (x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(d) : String(x));

function main() {
  const args = parseArgs(process.argv.slice(2));
  const fromMs = dayMs(args.from);
  const toMs = dayMs(args.to) + DAY_MS; // --to is inclusive

  const days = [];
  for (let t = fromMs; t < toMs; t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  const touched = days.filter((d) => HOLDOUT_DAYS.includes(d));
  if (touched.length && !args.holdout) {
    throw new Error(`${touched.join(', ')} are held-out days. Tune on other days; use --holdout only for the one final judgement.`);
  }

  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  for (const s of args.set) applyOverride(config, s);

  if (!fs.existsSync(args.db)) throw new Error(`no database at ${args.db}`);
  const db = new DatabaseSync(args.db, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 10000;');
  const started = Date.now();

  // SOL price over time, from the SOL readings stored with every new token
  const solSeries = db.prepare(`SELECT first_seen_ms AS ts, sol_price_usd AS price, sol_change_1h AS chg1h, sol_change_24h AS chg24h
      FROM tokens WHERE sol_price_usd IS NOT NULL AND first_seen_ms BETWEEN ? AND ? ORDER BY first_seen_ms`)
    .all(fromMs - 6 * 3_600_000, toMs + 6 * 3_600_000);

  const tokens = db.prepare(`SELECT mint, first_seen_ms, pool_address, dex_id, pool_created_ms, status_reason
      FROM tokens WHERE tracked = 1 AND first_seen_ms >= ? AND first_seen_ms < ? ORDER BY first_seen_ms`).all(fromMs, toMs);

  // Entries are only allowed up to pairAgeMinutes.max, and a trade lasts at most maxHoldMinutes,
  // so 3 hours of snapshots per token is plenty
  const followMs = 3 * 3_600_000;
  const snapQ = db.prepare(`SELECT ts_ms, found, pair_address, dex_id, price_usd, liquidity_usd, fdv, vol_m5, vol_h1,
      chg_m5, chg_h1, buys_m5, sells_m5 FROM snapshots WHERE mint = ? AND ts_ms <= ? ORDER BY ts_ms`);

  const candidates = [];
  let n = 0;
  for (const t of tokens) {
    n += 1;
    if (n % 5000 === 0) process.stderr.write(`  checked ${n}/${tokens.length} tokens\n`);
    const snaps = snapQ.all(t.mint, t.first_seen_ms + followMs);
    const idxs = findEntryCandidates(t, snaps, solSeries, config);
    if (idxs.length) candidates.push({ token: t, snaps, idxs });
  }

  const trades = runPortfolio(candidates, solSeries, config);
  const m = computeMetrics(trades, config);

  const name = args.name || `${config.version}_${args.from}_${args.to}`;
  const outDir = path.join('data', 'backtests', name);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ args, configVersion: config.version, tokens: tokens.length, coinsThatPassedFilter: candidates.length, metrics: m }, null, 2));
  const header = 'mint,dex,entry_utc,exit_utc,exit_reason,tp1,rug,pnl_usd,entry_liquidity_usd';
  const rows = trades.map((t) => [t.mint, t.dexId, new Date(t.entryTs).toISOString(), new Date(t.exitTs).toISOString(),
    t.exitReason, t.tp1Hit ? 1 : 0, t.rug ? 1 : 0, t.pnlUsd.toFixed(4), Math.round(t.entryLiquidityUsd)].join(','));
  fs.writeFileSync(path.join(outDir, 'trades.csv'), [header, ...rows].join('\n') + '\n');

  const lines = [
    `backtest ${name}  (config ${config.version}${args.set.length ? `, changed: ${args.set.join(' ')}` : ''})`,
    `days ${args.from} to ${args.to} | tokens ${tokens.length} | coins that passed the entry filter ${candidates.length} | took ${((Date.now() - started) / 1000).toFixed(0)} s`,
    `verdict: ${m.verdict}`,
    `closedTrades: ${m.closedTrades}`,
    `winRatePercent: ${fmt(m.winRatePercent)}`,
    `totalPnlUsd: ${fmt(m.totalPnlUsd)}`,
    `expectancyUsdPerTrade: ${fmt(m.expectancyUsdPerTrade, 3)}  (needs ${config.protocol.minExpectancyUsdPerTrade})`,
    `profitFactor: ${fmt(m.profitFactor)}  (needs above ${config.protocol.minProfitFactor})`,
    `rugRatePercent: ${fmt(m.rugRatePercent)}  (needs ${config.protocol.maxRugRatePercent} or less)`,
    `maxDrawdownPercent: ${fmt(m.maxDrawdownPercent)}`,
    `minEquityUsd: ${fmt(m.minEquityUsd)}`,
  ];
  for (const [title, g] of [['by exit reason', m.byExitReason], ['by DEX', m.byDex], ['by day (UTC)', m.byDay], ['by market regime', m.byRegime]]) {
    lines.push(`${title}:`);
    for (const [k, v] of Object.entries(g).sort((a, b) => b[1].trades - a[1].trades)) {
      lines.push(`  ${k.padEnd(16)} trades ${String(v.trades).padStart(4)}  pnl ${fmt(v.pnlUsd).padStart(8)}  wins ${v.wins}  rugs ${v.rugs}`);
    }
  }
  lines.push(`saved: ${outDir}/report.json and trades.csv`);
  console.log(lines.join('\n'));
}

try {
  main();
} catch (err) {
  console.error(`backtest: ${err.message}`);
  process.exit(1);
}
