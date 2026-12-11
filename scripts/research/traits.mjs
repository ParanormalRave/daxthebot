// Phase 3 research: which entry-time traits do tokens share that hit 2x before the -28% stop?
// Read-only. Tuning days only (Dec 2-6 UTC); it can never read the held-out days.
// Run: node --disable-warning=ExperimentalWarning scripts/research/traits.mjs ~/labels-dec11.db [dex|all]
import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2];
const dexFilter = process.argv[3] || 'pumpswap';
const FROM = Date.UTC(2026, 11, 2);
const TO = Date.UTC(2026, 11, 7);
const HOLD_MIN = 45;

const db = new DatabaseSync(file, { readOnly: true });
const rows = db.prepare(
  `SELECT * FROM labels
   WHERE window_complete = 1 AND first_seen_ms >= ? AND first_seen_ms < ?
     AND (? = 'all' OR dex_id = ?)`
).all(FROM, TO, dexFilter, dexFilter);

const win45 = (r) => r.up100_min != null && r.up100_min <= HOLD_MIN && (r.down28_min == null || r.up100_min < r.down28_min);
const rug45 = (r) => r.rugged === 1 && r.rug_min != null && r.rug_min <= HOLD_MIN;

function bucketBy(name, keyOf) {
  const groups = new Map();
  for (const r of rows) {
    const k = keyOf(r) ?? 'unknown';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return { name, groups };
}

function range(v, cuts) {
  if (v == null) return null;
  if (v < cuts[0]) return `< ${cuts[0]}`;
  for (let i = 1; i < cuts.length; i++) if (v < cuts[i]) return `${cuts[i - 1]} to ${cuts[i]}`;
  return `${cuts[cuts.length - 1]}+`;
}

const pct = (n, d) => (d ? ((100 * n) / d).toFixed(1) + '%' : '-');
function stats(list) {
  return {
    n: list.length,
    x2: pct(list.filter((r) => r.x2_before_stop === 1).length, list.length),
    w45: pct(list.filter(win45).length, list.length),
    r45: pct(list.filter(rug45).length, list.length),
    r48: pct(list.filter((r) => r.rugged === 1).length, list.length),
  };
}
const line = (k, s) => `  ${k}`.padEnd(24) + String(s.n).padStart(7) + s.x2.padStart(10) + s.w45.padStart(8) + s.r45.padStart(8) + s.r48.padStart(8);

const traits = [
  bucketBy('pool reserve $', (r) => range(r.reserve_usd, [10000, 20000, 30000, 50000, 100000])),
  bucketBy('fdv $', (r) => range(r.fdv_usd, [20000, 50000, 100000, 250000])),
  bucketBy('ends with pump', (r) => r.ends_with_pump),
  bucketBy('has social', (r) => r.has_social),
  bucketBy('community takeover', (r) => r.is_cto),
  bucketBy('found by', (r) => r.discovery_source),
  bucketBy('UTC hour', (r) => range(r.utc_hour, [6, 12, 18])),
  bucketBy('SOL 1h change %', (r) => range(r.sol_change_1h, [-1, 0, 1])),
  bucketBy('market', (r) => r.regime),
];
if (dexFilter === 'all') traits.unshift(bucketBy('dex', (r) => r.dex_id));

console.log(`dex=${dexFilter} | tuning days Dec 2-6 UTC | complete tokens: ${rows.length}`);
console.log('2x-first = 2x before -28% (48 h) | win45 = 2x before -28% within 45 min | rug45 = rugged within 45 min');
console.log('  group'.padEnd(24) + 'tokens'.padStart(7) + '2x-first'.padStart(10) + 'win45'.padStart(8) + 'rug45'.padStart(8) + 'rug48h'.padStart(8));
console.log(line('ALL', stats(rows)));
for (const t of traits) {
  console.log(`\n${t.name}`);
  for (const [k, list] of [...t.groups].sort((a, b) => b[1].length - a[1].length)) console.log(line(String(k), stats(list)));
}
