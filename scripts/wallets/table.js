// Wallet recorder results as tables.
//   npm run -s wallets:table            last 15 coins + repeat creators/funders/buyers
//   npm run -s wallets:table -- 40      last 40 coins
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { green, red, yellow, cyan, dim } from '../lib/color.js';

const DB = process.env.WALLETS_DB || 'data/recorder/wallets.db';
const N = Number(process.argv[2] || 15);
if (!fs.existsSync(DB)) { console.log(red(`no ${DB} yet`)); process.exit(0); }
const db = new DatabaseSync(DB, { readOnly: true });

const short = (s) => (s ? `${s.slice(0, 6)}…` : '-');
const pad = (s, n) => { const t = String(s ?? '-'); const vis = t.replace(/\x1b\[[0-9;]*m/g, ''); return t + ' '.repeat(Math.max(0, n - vis.length)); };
const time = (ms) => (ms ? new Date(ms).toISOString().slice(5, 16).replace('T', ' ') : '-');
const row = (cells, widths) => console.log(cells.map((c, i) => pad(c, widths[i])).join('  '));

const creatorCount = new Map(db.prepare('SELECT creator, COUNT(*) n FROM coins WHERE creator IS NOT NULL GROUP BY creator').all().map((r) => [r.creator, r.n]));
const funderCount = new Map(db.prepare('SELECT funder, COUNT(*) n FROM coins WHERE funder IS NOT NULL GROUP BY funder').all().map((r) => [r.funder, r.n]));
const total = db.prepare('SELECT COUNT(*) n, SUM(error IS NOT NULL) e, SUM(from_very_start = 1) s FROM coins').get();

console.log(cyan(`\nWALLET RECORDER  coins: ${total.n}  failed: ${total.e || 0}  read from the very first trade: ${total.s || 0}\n`));
const W = [12, 10, 7, 6, 10, 6, 10, 8, 30];
row(['checked UTC', 'coin', 'buyers', 'start', 'creator', 'coins', 'funder', 'SOL in', 'note'].map((h) => dim(h)), W);
const coins = db.prepare('SELECT * FROM coins ORDER BY checked_ms DESC LIMIT ?').all(N);
for (const c of coins) {
  if (c.error) { row([time(c.checked_ms), short(c.mint), red('FAILED'), '', '', '', '', '', red(c.error.slice(0, 40))], W); continue; }
  const cc = creatorCount.get(c.creator) || 0;
  const fc = funderCount.get(c.funder) || 0;
  row([
    time(c.checked_ms), short(c.mint), c.buyers_found,
    c.from_very_start ? green('yes') : yellow('no'),
    short(c.creator), cc > 1 ? red(`${cc}`) : cc,
    c.funder ? (fc > 1 ? red(short(c.funder)) : short(c.funder)) : dim('-'),
    c.funder_sol == null ? '-' : c.funder_sol.toFixed(2),
    c.creator_note ? yellow(c.creator_note.slice(0, 30)) : '',
  ], W);
}

function repeats(title, sql, label) {
  const rows = db.prepare(sql).all();
  console.log(cyan(`\n${title}`) + dim(rows.length ? '' : '  (none yet)'));
  if (!rows.length) return;
  row([dim(label), dim('coins'), dim('last seen UTC')], [46, 6, 12]);
  for (const r of rows) row([r.k, r.n, time(r.last)], [46, 6, 12]);
}
repeats('CREATORS WITH MORE THAN ONE COIN', 'SELECT creator k, COUNT(*) n, MAX(checked_ms) last FROM coins WHERE creator IS NOT NULL GROUP BY creator HAVING n > 1 ORDER BY n DESC LIMIT 10', 'creator wallet');
repeats('FUNDERS BEHIND MORE THAN ONE COIN', 'SELECT funder k, COUNT(*) n, MAX(checked_ms) last FROM coins WHERE funder IS NOT NULL GROUP BY funder HAVING n > 1 ORDER BY n DESC LIMIT 10', 'funder wallet');
repeats('WALLETS BUYING EARLY IN MORE THAN ONE COIN', 'SELECT wallet k, COUNT(*) n, MAX(ts_ms) last FROM buyers GROUP BY wallet HAVING n > 1 ORDER BY n DESC LIMIT 15', 'buyer wallet');
console.log(dim('\nstart = we read the coin from its very first trade (yes) or only the oldest part we could reach in 10,000 trades (no).'));
console.log(dim('coins = how many coins in this table the same creator made. Red = seen more than once.\n'));
