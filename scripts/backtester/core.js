// Backtester core (plan Phase 2): replays recorder snapshots through the paper scanner's own rules.
// Pure functions only (no database, no files), so they can be unit-tested.
//
// It reuses the scanner's code on purpose, so a backtest and a live paper run follow the same rules:
//  - evaluateEntryFilter (filters.js) decides entries
//  - computeBuyFill / computeSellFill / computeRugFill (paperEngine.js) charge fees, slippage and price impact
//  - evaluateExits (paperEngine.js) decides rug, stops, take-profits, max hold
// Stops fill at the next recorded price after the stop is crossed, so gaps (rugs, dumps) are not hidden.

import { evaluateEntryFilter } from '../paper-scanner/filters.js';
import {
  canAfford, computeBuyFill, computeSellFill, computeRugFill, evaluateExits, openPosition, closeFraction,
} from '../paper-scanner/paperEngine.js';

const DAY_MS = 86_400_000;

// Turn one recorder snapshot into the DexScreener-style pair object the scanner's filter expects.
export function snapshotToPair(snap, token) {
  return {
    pairAddress: snap.pair_address || token.pool_address || token.mint,
    dexId: snap.dex_id || token.dex_id || null,
    pairCreatedAt: token.pool_created_ms ?? null,
    priceUsd: snap.price_usd,
    liquidity: { usd: snap.liquidity_usd },
    fdv: snap.fdv,
    volume: { m5: snap.vol_m5, h1: snap.vol_h1 },
    txns: { m5: { buys: snap.buys_m5, sells: snap.sells_m5 } },
    priceChange: { m5: snap.chg_m5, h1: snap.chg_h1 },
  };
}

// SOL price and 1 h change known at time ts. series: [{ ts, price, chg1h, chg24h }] sorted by ts.
export function solAt(series, ts) {
  let lo = 0;
  let hi = series.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts <= ts) { best = series[mid]; lo = mid + 1; } else { hi = mid - 1; }
  }
  return best;
}

// Every snapshot index where the scanner would have been willing to buy this token.
export function findEntryCandidates(token, snaps, solSeries, config) {
  const minSol1h = Number.isFinite(config.entryFilter?.minSolChange1hPct) ? config.entryFilter.minSolChange1hPct : null;
  const out = [];
  for (let i = 0; i < snaps.length; i += 1) {
    const s = snaps[i];
    if (s.found !== 1 || !(s.price_usd > 0)) continue;
    const sol = solAt(solSeries, s.ts_ms);
    if (minSol1h !== null && sol && Number.isFinite(sol.chg1h) && sol.chg1h < minSol1h) continue;
    const res = evaluateEntryFilter(snapshotToPair(s, token), config, s.ts_ms);
    if (res.passed) out.push(i);
  }
  return out;
}

// Follow one position from snapshot index i until it is fully closed. Returns the trade.
export function simulatePosition(token, snaps, i, solSeries, config) {
  const solPriceAt = (ts) => solAt(solSeries, ts)?.price || config.paper.solPriceUsdFallback;
  const entry = snaps[i];
  const recent = snaps.slice(0, i + 1).filter((s) => s.found === 1 && s.price_usd > 0).slice(-2).map((s) => s.price_usd);
  const fill = computeBuyFill(recent, entry.liquidity_usd, config.paper.tradeSizeUsd, config, solPriceAt(entry.ts_ms));
  if (fill === null) return null;

  const st = { positions: {}, cashUsd: fill.cashDebit, realizedPnlUsd: 0, lockedAtaRentUsd: 0, ataRentReleaseEvents: 0, closedTrades: 0 };
  let pos = openPosition(st, token.mint, snapshotToPair(entry, token).pairAddress, fill, entry.liquidity_usd, entry.ts_ms);
  const exits = [];

  const close = (fraction, sellFill, reason, ts) => {
    const r = closeFraction(st, pos, fraction, sellFill, reason, new Date(ts).toISOString());
    exits.push({ reason, ts, fraction, pnlUsd: r.pnlUsd });
    if (!r.isFullClose && reason !== 'RUG') pos = st.positions[token.mint];
    return r.isFullClose || reason === 'RUG';
  };

  let lastTs = entry.ts_ms;
  for (let j = i + 1; j < snaps.length; j += 1) {
    const s = snaps[j];
    lastTs = s.ts_ms;
    const obs = { pairPresent: s.found === 1, priceUsd: s.price_usd, liquidityUsd: s.liquidity_usd, priceChangeM5: s.chg_m5 };
    const { position: next, decision } = evaluateExits(pos, obs, s.ts_ms, config);
    pos = next;
    st.positions[token.mint] = pos;
    if (decision.type !== 'EXIT') continue;
    const sol = solPriceAt(s.ts_ms);
    if (decision.reason === 'RUG') {
      if (close(1, computeRugFill(pos.costBasisRemainingUsd, config, sol), 'RUG', s.ts_ms)) break;
    } else {
      const qty = pos.qtyRemaining * decision.fraction;
      // Sell at the price that triggered the exit. (The live scanner uses the worse of the last two prices,
      // which are 15 s apart; recorder prices are 1-2 min apart, so that would sell at a stale price.)
      const sellFill = computeSellFill(qty, [s.price_usd], s.liquidity_usd, decision.exitKind, config, sol);
      if (close(decision.fraction, sellFill, decision.reason, s.ts_ms)) break;
    }
  }

  // Data ran out while still holding: the recorder stops following dead coins, so count those as rugs
  if (st.positions[token.mint]) {
    const dead = ['low_liquidity', 'no_pair', 'price_collapse'].includes(token.status_reason);
    const sol = solPriceAt(lastTs);
    if (dead) {
      close(1, computeRugFill(pos.costBasisRemainingUsd, config, sol), 'RUG', lastTs);
    } else {
      const last = snaps.filter((s) => s.found === 1 && s.price_usd > 0 && s.liquidity_usd > 0).at(-1);
      const sellFill = computeSellFill(pos.qtyRemaining, [last.price_usd], last.liquidity_usd, 'NORMAL', config, sol);
      close(1, sellFill, 'DATA_END', lastTs);
    }
  }

  const finalReason = exits.at(-1).reason;
  return {
    mint: token.mint,
    dexId: entry.dex_id || token.dex_id,
    entryTs: entry.ts_ms,
    exitTs: exits.at(-1).ts,
    entryPrice: fill.fillPrice,
    entryLiquidityUsd: entry.liquidity_usd,
    cashDebitUsd: fill.cashDebit,
    cashBackUsd: st.cashUsd,
    pnlUsd: st.realizedPnlUsd,
    exitReason: finalReason,
    tp1Hit: exits.some((e) => e.reason === 'TAKE_PROFIT_1'),
    rug: exits.some((e) => e.reason === 'RUG'),
    solChange24hAtEntry: solAt(solSeries, entry.ts_ms)?.chg24h ?? null,
  };
}

// Walk all candidates in time order with one shared $50 account: max open positions, cash, one trade per coin.
// candidates: [{ token, snaps, idxs }]. Returns closed trades in exit order.
export function runPortfolio(candidates, solSeries, config) {
  const events = [];
  for (const c of candidates) for (const i of c.idxs) events.push({ ts: c.snaps[i].ts_ms, c, i });
  events.sort((a, b) => a.ts - b.ts);

  const state = { positions: {}, cashUsd: config.paper.startingCashUsd };
  const open = [];
  const closed = [];
  const traded = new Set();

  const settleUntil = (ts) => {
    open.sort((a, b) => a.exitTs - b.exitTs);
    while (open.length && open[0].exitTs <= ts) {
      const t = open.shift();
      state.cashUsd += t.cashBackUsd;
      delete state.positions[t.mint];
      closed.push(t);
    }
  };

  for (const ev of events) {
    const mint = ev.c.token.mint;
    if (traded.has(mint)) continue;
    settleUntil(ev.ts);
    const sol = solAt(solSeries, ev.ts)?.price || config.paper.solPriceUsdFallback;
    if (!canAfford(state, config, mint, sol)) continue;
    const trade = simulatePosition(ev.c.token, ev.c.snaps, ev.i, solSeries, config);
    if (!trade) continue;
    traded.add(mint);
    state.cashUsd -= trade.cashDebitUsd;
    state.positions[mint] = true;
    open.push(trade);
  }
  settleUntil(Infinity);
  return closed;
}

// The same numbers the paper scanner's summary reports, plus breakdowns.
export function computeMetrics(trades, config) {
  const n = trades.length;
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const pnls = trades.map((t) => t.pnlUsd);
  const grossWin = sum(pnls.filter((p) => p > 0));
  const grossLoss = -sum(pnls.filter((p) => p < 0));
  const total = sum(pnls);

  let equity = config.paper.startingCashUsd;
  let peak = equity;
  let maxDd = 0;
  let minEquity = equity;
  for (const p of pnls) {
    equity += p;
    peak = Math.max(peak, equity);
    minEquity = Math.min(minEquity, equity);
    maxDd = Math.min(maxDd, peak > 0 ? (equity / peak - 1) * 100 : 0);
  }

  const group = (keyFn) => {
    const m = {};
    for (const t of trades) {
      const k = keyFn(t) ?? 'unknown';
      m[k] ??= { trades: 0, pnlUsd: 0, wins: 0, rugs: 0 };
      m[k].trades += 1;
      m[k].pnlUsd += t.pnlUsd;
      if (t.pnlUsd > 0) m[k].wins += 1;
      if (t.rug) m[k].rugs += 1;
    }
    return m;
  };
  const regime = (t) => (t.solChange24hAtEntry == null ? 'unknown' : t.solChange24hAtEntry <= -3 ? 'bear' : t.solChange24hAtEntry >= 3 ? 'bull' : 'flat');

  const m = {
    closedTrades: n,
    winRatePercent: n ? (100 * pnls.filter((p) => p > 0).length) / n : null,
    totalPnlUsd: total,
    expectancyUsdPerTrade: n ? total / n : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null),
    rugRatePercent: n ? (100 * trades.filter((t) => t.rug).length) / n : null,
    maxDrawdownPercent: maxDd,
    minEquityUsd: minEquity,
    byExitReason: group((t) => t.exitReason),
    byDex: group((t) => t.dexId),
    byDay: group((t) => new Date(Math.floor(t.entryTs / DAY_MS) * DAY_MS).toISOString().slice(0, 10)),
    byRegime: group(regime),
  };

  const p = config.protocol;
  m.criteria = {
    trades: { value: n, threshold: p.minTradesForVerdict, pass: n >= p.minTradesForVerdict },
    expectancy: { value: m.expectancyUsdPerTrade, threshold: p.minExpectancyUsdPerTrade, pass: m.expectancyUsdPerTrade >= p.minExpectancyUsdPerTrade },
    profitFactor: { value: m.profitFactor, threshold: p.minProfitFactor, pass: m.profitFactor > p.minProfitFactor },
    rugRate: { value: m.rugRatePercent, threshold: p.maxRugRatePercent, pass: m.rugRatePercent <= p.maxRugRatePercent },
  };
  const c = m.criteria;
  m.verdict = !c.trades.pass ? 'INCONCLUSIVE' : (c.expectancy.pass && c.profitFactor.pass && c.rugRate.pass ? 'PASS' : 'FAIL');
  return m;
}

// "exits.hardStopPercent=-20" -> sets config.exits.hardStopPercent to -20 (for one-parameter sweeps).
export function applyOverride(config, assignment) {
  const eq = assignment.indexOf('=');
  if (eq < 1) throw new Error(`--set needs path=value, got "${assignment}"`);
  const keys = assignment.slice(0, eq).split('.');
  const raw = assignment.slice(eq + 1);
  let value;
  try { value = JSON.parse(raw); } catch { value = raw; }
  let obj = config;
  for (const k of keys.slice(0, -1)) {
    if (!(k in obj)) throw new Error(`unknown config key "${keys.join('.')}"`);
    obj = obj[k];
  }
  const last = keys.at(-1);
  if (!(last in obj)) throw new Error(`unknown config key "${keys.join('.')}"`);
  obj[last] = value;
  return config;
}
