import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { createAlertMemory, validateThresholds, evaluateAlerts, renderOutbox } = await import(root + 'alerts.js');
const th = JSON.parse(fs.readFileSync(new URL('./fixtures/alerts.json', import.meta.url), 'utf8'));
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MIN = 60000;
const T = Date.UTC(2026, 10, 3, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const at = (m, over = {}) => {
  const nowMs = T + m * MIN;
  return { nowMs, nowIso: iso(nowMs), apiRequests15m: 100, apiFailures15m: 10, appendFailures: 0, candidateEvaluations: 100, candidateEvaluationsMissingData: 10, unknownDexIdCount: 0, lastNewTokenAtMs: nowMs - 5 * MIN, runStartedAtMs: nowMs - 60 * MIN, solChange1hPct: 1, solChange24hPct: -2, ...over };
};
const run = (input, memory = createAlertMemory(), thresholds = th) => evaluateAlerts(input, thresholds, memory);
const ev = (r) => r.events.map((e) => e.type);
check('1 thresholds file is valid', validateThresholds(th).ok === true);
check('2 a quiet input raises nothing', run(at(0)).events.length === 0);

let r = run(at(0, { apiFailures15m: 25 }));
check('3 25 failures of 100 requests = 25% (> 20): warn, value 25, threshold 20', r.events.length === 1 && r.events[0].type === 'api_failure_rate' && r.events[0].severity === 'warn' && r.events[0].value === 25 && r.events[0].threshold === 20 && r.events[0].detail === 'rate_above_threshold' && r.events[0].ts === iso(T));
check('4 10 requests (< minRequests 20) never alert even at 100% failures', run(at(0, { apiRequests15m: 10, apiFailures15m: 10 })).events.length === 0);
check('5 exactly 20% (4 of 20) is not above the threshold', run(at(0, { apiRequests15m: 20, apiFailures15m: 4 })).events.length === 0);

r = run(at(0, { appendFailures: 2 }));
check('6 2 new append failures: critical, value 2, threshold 0, baseline moves to 2', r.events.length === 1 && r.events[0].type === 'append_failures' && r.events[0].severity === 'critical' && r.events[0].value === 2 && r.events[0].threshold === 0 && r.memory.lastAppendFailures === 2);
check('7 the same count again raises nothing', run(at(1, { appendFailures: 2 }), r.memory).events.length === 0);
const r3 = run(at(2, { appendFailures: 3 }), r.memory);
check('8 a third failure 2 minutes later is worse, so it is emitted (value 3, threshold 2)', r3.events.length === 1 && r3.events[0].value === 3 && r3.events[0].threshold === 2);

check('9 31 minutes without a new token alerts (value 31, threshold 30)', same(run(at(0, { lastNewTokenAtMs: T - 31 * MIN })).events.map((e) => [e.type, e.value, e.threshold]), [['feed_stalled', 31, 30]]));
check('10 exactly 30 minutes does not alert', run(at(0, { lastNewTokenAtMs: T - 30 * MIN })).events.length === 0);
check('11 no new-token time falls back to the run start (45 minutes ago = value 45)', same(run(at(0, { lastNewTokenAtMs: null, runStartedAtMs: T - 45 * MIN })).events.map((e) => e.value), [45]));
check('12 both times unknown never alerts', run(at(0, { lastNewTokenAtMs: null, runStartedAtMs: null })).events.length === 0);

r = run(at(0, { candidateEvaluations: 200, candidateEvaluationsMissingData: 101 }));
check('13 101 of 200 evaluations missing data = 50.5% (> 50): value 50.5, threshold 50', r.events.length === 1 && r.events[0].type === 'missing_data_rate' && r.events[0].value === 50.5 && r.events[0].threshold === 50);
check('14 199 evaluations (< minEvaluations 200) never alert', run(at(0, { candidateEvaluations: 199, candidateEvaluationsMissingData: 199 })).events.length === 0);
check('15 exactly 50% (100 of 200) does not alert', run(at(0, { candidateEvaluations: 200, candidateEvaluationsMissingData: 100 })).events.length === 0);

r = run(at(0, { unknownDexIdCount: 1 }));
check('16 a new unknown dex id is an info event (value 1, threshold 0) and moves the baseline', r.events.length === 1 && r.events[0].type === 'unknown_dex_id' && r.events[0].severity === 'info' && r.events[0].value === 1 && r.events[0].threshold === 0 && r.memory.lastUnknownDexIdCount === 1);
check('17 the same count again raises nothing', run(at(1, { unknownDexIdCount: 1 }), r.memory).events.length === 0);
r = run(at(0, { solChange1hPct: 8 }));
check('18 a move of exactly 8% (>= threshold) alerts: info, value 8, threshold 8', r.events.length === 1 && r.events[0].type === 'sol_move' && r.events[0].severity === 'info' && r.events[0].value === 8 && r.events[0].threshold === 8 && r.events[0].detail === 'absolute_change_above_threshold');
check('19 7.99% does not alert', run(at(0, { solChange1hPct: 7.99 })).events.length === 0);
r = run(at(0, { solChange1hPct: 12, solChange24hPct: -30 }));
check('20 both horizons trigger: ratios 12/8 = 1.5 and 30/15 = 2.0, so the 24h move (-30, threshold 15) is reported once', r.events.length === 1 && r.events[0].value === -30 && r.events[0].threshold === 15);

const first = run(at(0, { apiFailures15m: 25 }));
check('21 the same 25% ten minutes later is suppressed', run(at(10, { apiFailures15m: 25 }), first.memory).events.length === 0);
const worse = run(at(10, { apiFailures15m: 30 }), first.memory);
check('22 a worse 30% ten minutes later is emitted (value 30)', worse.events.length === 1 && worse.events[0].value === 30);
check('23 the same 25% after 61 minutes (window passed) is emitted again', ev(run(at(61, { apiFailures15m: 25 }), first.memory)).join() === 'api_failure_rate');
const s1 = run(at(0, { solChange1hPct: -9 }));
check('24 sol_move compares absolute values: +9.5 after -9 is worse and emitted', ev(run(at(10, { solChange1hPct: 9.5 }), s1.memory)).join() === 'sol_move');
check('25 -8.5 after -9 is not worse and is suppressed', run(at(10, { solChange1hPct: -8.5 }), s1.memory).events.length === 0);

const nothing = { nowMs: T, nowIso: iso(T), apiRequests15m: null, apiFailures15m: null, appendFailures: null, candidateEvaluations: null, candidateEvaluationsMissingData: null, unknownDexIdCount: null, lastNewTokenAtMs: null, runStartedAtMs: null, solChange1hPct: null, solChange24hPct: null };
check('26 every unknown (null) input raises nothing and does not throw', run(nothing).events.length === 0);
check('27 a missing input object raises nothing', run(null).events.length === 0);

const bad = structuredClone(th);
delete bad.sol_move;
bad.repeatSuppressionMinutes = -1;
const v = validateThresholds(bad);
check('28 broken thresholds are reported (2 problems)', v.ok === false && v.errors.length === 2);
check('29 evaluating with broken thresholds raises nothing', run(at(0, { apiFailures15m: 25 }), createAlertMemory(), bad).events.length === 0);

const deepFreeze = (o) => { Object.values(o).forEach((x) => { if (x && typeof x === 'object') deepFreeze(x); }); return Object.freeze(o); };
const frozenMemory = deepFreeze(createAlertMemory());
let out = null;
let threw = false;
try { out = evaluateAlerts(deepFreeze(at(0, { appendFailures: 3 })), deepFreeze(structuredClone(th)), frozenMemory); } catch { threw = true; }
check('30 frozen inputs are never mutated: no throw, new memory returned, baseline 3 while the original stays 0', !threw && out !== null && out.memory !== frozenMemory && out.memory.lastAppendFailures === 3 && frozenMemory.lastAppendFailures === 0);

const off = structuredClone(th);
off.append_failures.alertOnAnyNew = false;
off.unknown_dex_id.alertOnAnyNew = false;
check('31 alertOnAnyNew false switches those two conditions off (FAILS until the fix)', run(at(0, { appendFailures: 2, unknownDexIdCount: 1 }), createAlertMemory(), off).events.length === 0);

const e = (m, type, severity, value, threshold) => ({ ts: iso(T + m * MIN), type, severity, detail: 'x', value, threshold });
const list = [e(-40, 'a', 'warn', 1, 2), e(-35, 'api_failure_rate', 'warn', 25, 20), e(-10, 'sol_move', 'info', -9, 8), e(5, 'later', 'info', 1, 1)];
check('32 outbox keeps events from the last 35 minutes in input order (exactly 35 minutes old is kept; older and future ones are dropped)', renderOutbox(list, T, 35) === `${iso(T - 35 * MIN)} | api_failure_rate | warn | 25 | 20\n${iso(T - 10 * MIN)} | sol_move | info | -9 | 8`);
check('33 an empty or fully-old list renders exactly NONE', renderOutbox([], T, 35) === 'NONE' && renderOutbox([list[0]], T, 35) === 'NONE');
check('34 bad arguments render NONE instead of throwing', renderOutbox(null, T, 35) === 'NONE' && renderOutbox(list, T, NaN) === 'NONE');
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
