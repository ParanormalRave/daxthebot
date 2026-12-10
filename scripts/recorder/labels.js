// Labeller logic (SPEC Phase 2): turns one token's snapshots into outcome labels.
// Pure functions only, so they can be unit-tested without a database.
//
// Lessons from the Dec 2-3 data built in here:
//  - A rug is a LIQUIDITY collapse. After a pull the price often stays frozen (65% of
//    pumpswap rugs still showed half the entry price or more), so price alone misses rugs.
//  - Single readings more than 20x away from both neighbours are bad data (e.g. 2,653,534x)
//    and are dropped.
//  - After a rug the position is worth ~0, so -28% and -50% count as hit at the rug time.

export const DEFAULTS = Object.freeze({
  windowHours: 48,          // the recorder follows a token for 48 h
  spikeFactor: 20,          // a reading >20x away from both neighbours is bad data
  rugLiqUsd: 300,           // liquidity under this counts as pulled (recorder kills at $300 x3)...
  comebackLiqUsd: 1000,     // ...unless a later reading is back at or above this
  crashFraction: 0.1,       // price at or below 10% of the first price = crash (dev dump)
  bearSol24hPct: -3,        // SOL 24 h change at first sight: <= -3% bear, >= +3% bull
  bullSol24hPct: 3,
});

const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

// Drop bad price readings. Input: [{ ts, price }] sorted by ts, price > 0.
// Returns { kept, dropped }.
export function dropSpikes(points, factor = DEFAULTS.spikeFactor) {
  const kept = [];
  let dropped = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i].price;
    const next = i + 1 < points.length ? points[i + 1].price : null;
    const next2 = i + 2 < points.length ? points[i + 2].price : null;
    if (kept.length === 0) {
      // First reading: drop only an upward spike that the next two readings agree is wrong
      if (next !== null && next2 !== null && p > factor * next && next2 < 3 * next && next2 > next / 3) {
        dropped += 1;
        continue;
      }
      kept.push(points[i]);
      continue;
    }
    const prev = kept[kept.length - 1].price;
    const spikeUp = p > factor * prev && (next === null || p > factor * next);
    const dipDown = p < prev / factor && next !== null && p < next / factor;
    if (spikeUp || dipDown) {
      dropped += 1;
      continue;
    }
    kept.push(points[i]);
  }
  return { kept, dropped };
}

// First time a rug happened: liquidity under rugLiqUsd with no later comeback.
// Input: [{ ts, liq }] sorted by ts (liq may be null). Returns ts or null.
export function findRugTs(liqPoints, opts = DEFAULTS) {
  let lastComebackIdx = -1;
  for (let i = 0; i < liqPoints.length; i += 1) {
    const l = liqPoints[i].liq;
    if (l !== null && l >= opts.comebackLiqUsd) lastComebackIdx = i;
  }
  for (let i = lastComebackIdx + 1; i < liqPoints.length; i += 1) {
    const l = liqPoints[i].liq;
    if (l !== null && l < opts.rugLiqUsd) return liqPoints[i].ts;
  }
  return null;
}

export function regimeOf(sol24h, opts = DEFAULTS) {
  if (sol24h === null || sol24h === undefined || !Number.isFinite(sol24h)) return 'unknown';
  if (sol24h <= opts.bearSol24hPct) return 'bear';
  if (sol24h >= opts.bullSol24hPct) return 'bull';
  return 'flat';
}

// Label one token. snaps: [{ ts, found, price, liq }] sorted by ts.
// startMs: first_seen_ms; nowMs: when the labeller runs; ended: recorder stopped following.
export function labelToken(snaps, { startMs, nowMs, ended = false, statusReason = null } = {}, opts = DEFAULTS) {
  const endMs = startMs + opts.windowHours * 3_600_000;
  const inWindow = snaps.filter((s) => s.found === 1 && s.ts <= endMs);
  const pricePts = inWindow.filter((s) => Number.isFinite(s.price) && s.price > 0).map((s) => ({ ts: s.ts, price: s.price }));
  const { kept, dropped } = dropSpikes(pricePts, opts.spikeFactor);

  const out = {
    t0_ms: null, p0: null, n_snaps: inWindow.length, last_ms: inWindow.length ? inWindow[inWindow.length - 1].ts : null,
    window_complete: ended || nowMs >= endMs ? 1 : 0,
    up50_min: null, up100_min: null, up200_min: null, down28_min: null, down50_min: null,
    peak_mult: null, peak_min: null, final_mult: null,
    rugged: 0, rug_min: null, crashed: 0, crash_min: null, liq_dead_at_start: 0,
    x2_before_stop: 0, spikes_dropped: dropped, dead: 0,
  };
  if (kept.length === 0) return out;

  const t0 = kept[0].ts;
  const p0 = kept[0].price;
  out.t0_ms = t0;
  out.p0 = p0;
  const mins = (ts) => r1((ts - t0) / 60_000);

  const liqPts = inWindow.map((s) => ({ ts: s.ts, liq: Number.isFinite(s.liq) ? s.liq : null }));
  const firstLiq = liqPts.find((x) => x.liq !== null);
  if (firstLiq && firstLiq.liq < opts.rugLiqUsd && firstLiq.ts <= t0) out.liq_dead_at_start = 1;
  let rugTs = findRugTs(liqPts, opts);
  if (rugTs === null && statusReason === 'low_liquidity' && out.last_ms !== null) rugTs = out.last_ms;
  if (rugTs !== null && rugTs <= t0) rugTs = t0;

  let peak = 1;
  let peakTs = t0;
  for (const pt of kept) {
    if (rugTs !== null && pt.ts >= rugTs) break;
    const m = pt.price / p0;
    if (m > peak) { peak = m; peakTs = pt.ts; }
    if (out.up50_min === null && m >= 1.5) out.up50_min = mins(pt.ts);
    if (out.up100_min === null && m >= 2) out.up100_min = mins(pt.ts);
    if (out.up200_min === null && m >= 3) out.up200_min = mins(pt.ts);
    if (out.down28_min === null && m <= 0.72) out.down28_min = mins(pt.ts);
    if (out.down50_min === null && m <= 0.5) out.down50_min = mins(pt.ts);
    if (out.crash_min === null && m <= opts.crashFraction) out.crash_min = mins(pt.ts);
  }
  out.peak_mult = Math.round(peak * 1000) / 1000;
  out.peak_min = mins(peakTs);

  if (rugTs !== null) {
    out.rugged = 1;
    out.rug_min = mins(rugTs);
    if (out.down28_min === null) out.down28_min = out.rug_min;
    if (out.down50_min === null) out.down50_min = out.rug_min;
    out.final_mult = 0;
  } else {
    out.final_mult = Math.round((kept[kept.length - 1].price / p0) * 1000) / 1000;
  }
  if (out.crash_min !== null || statusReason === 'price_collapse') out.crashed = 1;
  out.x2_before_stop = out.up100_min !== null && (out.down28_min === null || out.up100_min < out.down28_min) ? 1 : 0;
  out.dead = out.rugged || out.crashed || ['low_liquidity', 'price_collapse', 'no_pair'].includes(statusReason) ? 1 : 0;
  return out;
}
