import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { numOrNull, isNonEmptyString, round } from './util.js';

const CONDITIONAL_NOTE =
  'Results are conditional on tokens above the reserve floor and say nothing about the whole market.';

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Return the lowercased event/type marker of a log row
function rowType(row) {
  if (isNonEmptyString(row.event)) return row.event.trim().toLowerCase();
  if (isNonEmptyString(row.type)) return row.type.trim().toLowerCase();
  return '';
}

// Classify one observations-log row by its event marker (the file decides it is an observation)
function classifyObservationRow(row) {
  const type = rowType(row);
  if (type.includes('security')) return 'security';
  if (type.includes('rejection') || type.includes('reject')) return 'rejection';
  return 'observation';
}

// Stream one JSONL file and yield parsed object rows, counting bad lines
async function* streamJsonl(filePath, stats) {
  if (!isNonEmptyString(filePath) || !fs.existsSync(filePath)) return;
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of reader) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      stats.corruptLines += 1;
      continue;
    }
    if (!isObject(parsed)) {
      stats.corruptLines += 1;
      continue;
    }
    stats.rows += 1;
    yield parsed;
  }
}

// Read every row of one JSONL file, returning rows and parse statistics
export async function readJsonl(filePath) {
  const stats = { rows: 0, corruptLines: 0 };
  const rows = [];
  try {
    for await (const row of streamJsonl(filePath, stats)) rows.push(row);
  } catch {
    stats.readError = true;
  }
  return {
    rows,
    rowCount: stats.rows,
    corruptLines: stats.corruptLines,
    readError: stats.readError === true,
  };
}

// Return the PnL of one trade fill row, or null
function tradePnl(row) {
  return numOrNull(row.pnlUsd ?? row.pnl ?? row.realizedPnlUsd);
}

// Return the exit reason of a trade row, or null
function tradeReason(row) {
  return isNonEmptyString(row.exitReason) ? row.exitReason.trim() : null;
}

// Return the trade event of a row ('entry', 'partial_exit', 'exit') or an empty string
function tradeEvent(row) {
  const type = rowType(row);
  if (type === 'entry' || type === 'partial_exit' || type === 'exit') return type;
  if (isNonEmptyString(row.exitReason)) return 'exit';
  return '';
}

// Return the position key of a trade row
function positionKey(row) {
  if (isNonEmptyString(row.positionId)) return row.positionId.trim();
  const mint = isNonEmptyString(row.mint) ? row.mint.trim() : null;
  if (mint === null) return 'unknown';
  const entryAtMs = numOrNull(row.entryAtMs);
  return entryAtMs === null ? mint : `${mint}:${entryAtMs}`;
}

// Group trade rows into positions keyed by positionId
function groupPositions(trades) {
  const positions = new Map();
  for (const row of trades) {
    const key = positionKey(row);
    let position = positions.get(key);
    if (!position) {
      position = {
        positionId: key,
        mint: null,
        discoverySource: null,
        dexId: null,
        exitReason: null,
        pnlUsd: 0,
        pnlKnown: true,
        hasExit: false,
      };
      positions.set(key, position);
    }
    if (position.mint === null && isNonEmptyString(row.mint)) position.mint = row.mint.trim();
    if (position.discoverySource === null && isNonEmptyString(row.discoverySource)) {
      position.discoverySource = row.discoverySource.trim();
    }
    if (position.dexId === null && isNonEmptyString(row.dexId)) position.dexId = row.dexId.trim();
    const event = tradeEvent(row);
    if (event === 'entry') continue;
    if (event === 'exit') {
      position.hasExit = true;
      const reason = tradeReason(row);
      if (reason !== null) position.exitReason = reason;
    }
    if (event === 'partial_exit' || event === 'exit') {
      const pnl = tradePnl(row);
      if (pnl === null) position.pnlKnown = false;
      else position.pnlUsd += pnl;
    }
  }
  return [...positions.values()];
}

// Return the median of a numeric list, or null
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Return the p90 of a numeric list (nearest-rank), or null
function percentile90(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1);
  return sorted[index];
}

// Group closed positions by a key and accumulate count, wins, losses and PnL
function groupTrades(positions, keyOf) {
  const groups = {};
  for (const position of positions) {
    const key = keyOf(position) ?? 'unknown';
    if (!isObject(groups[key])) groups[key] = { trades: 0, wins: 0, losses: 0, pnlUsd: 0 };
    groups[key].trades += 1;
    if (position.pnlUsd !== null && position.pnlUsd > 0) groups[key].wins += 1;
    if (position.pnlUsd !== null && position.pnlUsd < 0) groups[key].losses += 1;
    if (position.pnlUsd !== null) groups[key].pnlUsd += position.pnlUsd;
  }
  return groups;
}

// Compute equity floor and peak-to-trough drawdown from the equity curve
function equityStats(equityCurve) {
  const points = (Array.isArray(equityCurve) ? equityCurve : [])
    .map((point) => numOrNull(point?.equityCostBasisUsd))
    .filter((value) => value !== null);
  if (points.length === 0) return { minEquityCostBasisUsd: null, maxDrawdownPercent: null };
  let peak = points[0];
  let maxDrawdown = 0;
  for (const value of points) {
    if (value > peak) peak = value;
    if (peak > 0) {
      const drawdown = ((value - peak) / peak) * 100;
      if (drawdown < maxDrawdown) maxDrawdown = drawdown;
    }
  }
  return {
    minEquityCostBasisUsd: Math.min(...points),
    maxDrawdownPercent: round(maxDrawdown, 4),
  };
}

// Return the take-profit and hard-stop price multipliers from config.exits
function outcomeMultipliers(exits) {
  const gain = numOrNull(exits?.takeProfit1?.gainPercent);
  const stop = numOrNull(exits?.hardStopPercent);
  return {
    up: gain === null ? null : 1 + gain / 100,
    down: stop === null ? null : 1 + stop / 100,
  };
}

// Create an accumulator of per-mint first price and +take-profit / -hard-stop outcome
function createOutcomeTracker(upMultiplier, downMultiplier) {
  const state = new Map();
  const add = (row) => {
    const mint = isNonEmptyString(row?.mint) ? row.mint.trim() : null;
    const price = numOrNull(row?.priceUsd);
    if (mint === null || price === null || price <= 0) return;
    const entry = state.get(mint);
    if (!entry) {
      state.set(mint, { firstPrice: price, outcome: 'NEITHER' });
      return;
    }
    if (entry.outcome !== 'NEITHER') return;
    if (upMultiplier !== null && price >= entry.firstPrice * upMultiplier) {
      entry.outcome = 'UP_FIRST';
    } else if (downMultiplier !== null && price <= entry.firstPrice * downMultiplier) {
      entry.outcome = 'DOWN_FIRST';
    }
  };
  const result = () => {
    const tokens = {};
    let upFirst = 0;
    let downFirst = 0;
    for (const [mint, entry] of state.entries()) {
      tokens[mint] = entry.outcome;
      if (entry.outcome === 'UP_FIRST') upFirst += 1;
      if (entry.outcome === 'DOWN_FIRST') downFirst += 1;
    }
    return { tokens, upFirst, downFirst, observedTokens: state.size };
  };
  return { add, result };
}

// Compute per-mint +take-profit / -hard-stop outcomes from snapshot rows
function tokenOutcomes(snapshots, upMultiplier, downMultiplier) {
  const tracker = createOutcomeTracker(upMultiplier, downMultiplier);
  for (const row of snapshots) tracker.add(row);
  return tracker.result();
}

// Copy a map of numeric counts with trimmed keys, or null when absent
function numericCounts(source) {
  if (!isObject(source)) return null;
  const counts = {};
  for (const [key, value] of Object.entries(source)) {
    const numeric = numOrNull(value);
    if (numeric === null) continue;
    counts[key.trim()] = numeric;
  }
  return counts;
}

// Build the descriptive funnel counters by discovery source and dexId
function buildFunnel(observations, trades, securityRows, state, candidateRows = []) {
  const stages = [
    'discovered',
    'tracked',
    'droppedBelowReserveFloor',
    'graduatedToAmmPair',
    'entryFilterPassed',
    'securityChecked',
    'securityPassed',
    'securityUnavailable',
    'positionOpened',
  ];
  const bySource = {};
  const byDexId = {};
  const ensure = (bucket, key) => {
    if (!isObject(bucket[key])) {
      bucket[key] = {};
      for (const stage of stages) bucket[key][stage] = 0;
    }
    return bucket[key];
  };
  const keyOf = (row) => ({
    source: isNonEmptyString(row.discoverySource) ? row.discoverySource.trim() : 'unknown',
    dexId: isNonEmptyString(row.dexId) ? row.dexId.trim() : 'unknown',
  });
  const bumpStage = (row, stage) => {
    const keys = keyOf(row);
    ensure(bySource, keys.source)[stage] += 1;
    ensure(byDexId, keys.dexId)[stage] += 1;
  };
  const mintOf = (row) => (isNonEmptyString(row.mint) ? row.mint.trim() : null);
  const bumpChecked = (row) => {
    bumpStage(row, 'securityChecked');
    bumpStage(row, 'entryFilterPassed');
  };

  for (const row of observations) {
    bumpStage(row, 'discovered');
    if (row.tracked === true) bumpStage(row, 'tracked');
    if (row.tracked === false && row.reason === 'below_min_reserve') bumpStage(row, 'droppedBelowReserveFloor');
  }

  const countedMints = new Set();
  const byMint = new Map();
  let anonymous = 0;
  for (const row of candidateRows) {
    const mint = mintOf(row);
    const key = mint ?? `anonymous:${anonymous++}`;
    let entry = byMint.get(key);
    if (!entry) {
      entry = {
        latest: row,
        mint,
        everFilterPassed: false,
        everChecked: false,
        everSecurityPassed: false,
        everUnavailable: false,
      };
      byMint.set(key, entry);
    }
    entry.latest = row;
    if (row.passed === true) entry.everFilterPassed = true;
    const status = isNonEmptyString(row.securityStatus) ? row.securityStatus.trim().toLowerCase() : '';
    if (status === 'passed' || status === 'rejected' || status === 'unavailable') entry.everChecked = true;
    if (status === 'passed') entry.everSecurityPassed = true;
    if (status === 'unavailable') entry.everUnavailable = true;
    if (mint !== null) countedMints.add(mint);
  }
  for (const entry of byMint.values()) {
    if (entry.everFilterPassed) bumpStage(entry.latest, 'entryFilterPassed');
    if (entry.everChecked) bumpStage(entry.latest, 'securityChecked');
    if (entry.everSecurityPassed) bumpStage(entry.latest, 'securityPassed');
    if (entry.everUnavailable) bumpStage(entry.latest, 'securityUnavailable');
  }

  const legacyByMint = new Map();
  anonymous = 0;
  for (const row of securityRows) {
    const mint = mintOf(row);
    if (mint !== null && countedMints.has(mint)) continue;
    const key = mint ?? `anonymous:${anonymous++}`;
    if (legacyByMint.has(key)) continue;
    legacyByMint.set(key, row);
  }
  for (const row of legacyByMint.values()) {
    bumpChecked(row);
    if (row.unavailable === true) bumpStage(row, 'securityUnavailable');
    else if (row.passed === true) bumpStage(row, 'securityPassed');
  }

  for (const trade of trades) {
    if (tradeEvent(trade) === 'entry') bumpStage(trade, 'positionOpened');
  }
  if (isObject(state?.watchlist)) {
    for (const entry of Object.values(state.watchlist)) {
      if (isObject(entry?.ammPair)) bumpStage(entry, 'graduatedToAmmPair');
    }
  }

  const totals = {};
  for (const stage of stages) {
    totals[stage] = Object.values(bySource).reduce((sum, group) => sum + group[stage], 0);
  }
  return { totals, bySource, byDexId };
}

// Build every metric from the parsed log rows and optional state
export function buildMetrics(input = {}) {
  const trades = Array.isArray(input.trades) ? input.trades : [];
  const observations = Array.isArray(input.observations) ? input.observations : [];
  const snapshots = Array.isArray(input.snapshots) ? input.snapshots : [];
  const rejections = Array.isArray(input.rejections) ? input.rejections : [];
  const securityRows = Array.isArray(input.securityRows) ? input.securityRows : [];
  const state = isObject(input.state) ? input.state : {};

  const closed = groupPositions(trades)
    .filter((position) => position.hasExit)
    .map((position) => ({
      positionId: position.positionId,
      mint: position.mint,
      discoverySource: position.discoverySource,
      dexId: position.dexId,
      exitReason: position.exitReason,
      pnlUsd: position.pnlKnown ? position.pnlUsd : null,
    }));

  const closedTrades = closed.length;
  const unknownPnlTrades = closed.filter((position) => position.pnlUsd === null).length;
  const pnls = closed
    .map((position) => position.pnlUsd)
    .filter((value) => value !== null);
  const wins = pnls.filter((value) => value > 0).length;
  const losses = pnls.filter((value) => value < 0).length;
  const grossProfit = pnls.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(pnls.filter((value) => value < 0).reduce((sum, value) => sum + value, 0));
  const totalPnlUsd = pnls.reduce((sum, value) => sum + value, 0);
  const rugCount = closed.filter((position) => position.exitReason === 'RUG').length;

  const exitReasons = {};
  for (const position of closed) {
    const key = position.exitReason ?? 'UNKNOWN';
    exitReasons[key] = (exitReasons[key] ?? 0) + 1;
  }

  let rejectionsByRule = numericCounts(state.entryRejectionsByRule);
  if (rejectionsByRule === null) {
    rejectionsByRule = {};
    for (const row of rejections) {
      const rules = Array.isArray(row.failedRules) ? row.failedRules : [row.rule ?? row.failedRule];
      for (const rule of rules) {
        if (!isNonEmptyString(rule)) continue;
        const key = rule.trim();
        rejectionsByRule[key] = (rejectionsByRule[key] ?? 0) + 1;
      }
    }
  }

  let securityRejections = numericCounts(state.securityRejectionsByReason);
  if (securityRejections === null) {
    securityRejections = {};
    for (const row of securityRows) {
      if (row.passed === true || row.unavailable === true) continue;
      const reasons = Array.isArray(row.reasons) ? row.reasons : [row.reason];
      for (const reason of reasons) {
        if (!isNonEmptyString(reason)) continue;
        const key = reason.trim();
        securityRejections[key] = (securityRejections[key] ?? 0) + 1;
      }
    }
  }

  const candidateEvaluations = numOrNull(state.counters?.candidateEvaluations);
  const missingCandidateEvaluations = numOrNull(state.counters?.candidateEvaluationsMissingData);
  const missingDataRejectRate =
    candidateEvaluations !== null && candidateEvaluations > 0 && missingCandidateEvaluations !== null
      ? round((missingCandidateEvaluations / candidateEvaluations) * 100, 4)
      : null;

  const graduations = [];
  if (isObject(state.watchlist)) {
    for (const entry of Object.values(state.watchlist)) {
      const delay = numOrNull(entry?.graduationDelayMinutes);
      if (delay !== null) graduations.push(delay);
    }
  }

  const dropCounters = {};
  if (isObject(state.counters)) {
    for (const [key, value] of Object.entries(state.counters)) {
      if (/drop/i.test(key) || /feedgap/i.test(key)) {
        const numeric = numOrNull(value);
        if (numeric !== null) dropCounters[key] = numeric;
      }
    }
  }

  const equity = equityStats(state.equityCurve);
  const multipliers = outcomeMultipliers(input.exits);
  const outcomes = isObject(input.snapshotOutcomes)
    ? {
        tokens: isObject(input.snapshotOutcomes.tokens) ? input.snapshotOutcomes.tokens : {},
        upFirst: numOrNull(input.snapshotOutcomes.upFirst) ?? 0,
        downFirst: numOrNull(input.snapshotOutcomes.downFirst) ?? 0,
        observedTokens: numOrNull(input.snapshotOutcomes.observedTokens) ?? 0,
      }
    : tokenOutcomes(snapshots, multipliers.up, multipliers.down);
  const sorted = [...closed].filter((position) => position.pnlUsd !== null).sort((a, b) => b.pnlUsd - a.pnlUsd);

  return {
    closedTrades,
    unknownPnlTrades,
    wins,
    losses,
    winRatePercent: pnls.length > 0 ? round((wins / pnls.length) * 100, 4) : null,
    totalPnlUsd: round(totalPnlUsd, 6),
    averagePnlUsd: pnls.length > 0 ? round(totalPnlUsd / pnls.length, 6) : null,
    expectancyUsdPerTrade: pnls.length > 0 ? round(totalPnlUsd / pnls.length, 6) : null,
    profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss, 6) : null,
    rugCount,
    rugRatePercent: closedTrades > 0 ? round((rugCount / closedTrades) * 100, 4) : null,
    openPositions: isObject(state.positions) ? Object.keys(state.positions).length : 0,
    minEquityCostBasisUsd: equity.minEquityCostBasisUsd,
    maxDrawdownPercent: equity.maxDrawdownPercent,
    appendFailures: numOrNull(state.counters?.appendFailures) ?? 0,
    ataRentReleaseEvents: numOrNull(state.ataRentReleaseEvents),
    byDiscoverySource: groupTrades(closed, (position) => position.discoverySource),
    byExitReason: groupTrades(closed, (position) => position.exitReason),
    exitReasonCounts: exitReasons,
    best5: sorted.slice(0, 5),
    worst5: sorted.slice(-5).reverse(),
    entryRejectionsByRule: rejectionsByRule,
    securityRejectionsByReason: securityRejections,
    missingDataRejectRate,
    graduationDelayMinutes: {
      min: graduations.length > 0 ? Math.min(...graduations) : null,
      median: median(graduations),
      p90: percentile90(graduations),
    },
    dropCounters,
    observedTokens: outcomes.observedTokens,
    hit100BeforeMinus28: { upFirst: outcomes.upFirst, downFirst: outcomes.downFirst },
    tokenOutcomes: outcomes.tokens,
    eventsByType: isObject(input.eventsByType) ? input.eventsByType : {},
  };
}

// Build one scorecard criterion with its value, threshold and pass state
function criterion(name, value, threshold, passed, operational = false, informational = false) {
  return { name, value, threshold, passed, operational, informational };
}

// Apply config.protocol thresholds and decide the final verdict
export function evaluateScorecard(metrics, config) {
  const m = isObject(metrics) ? metrics : {};
  const protocol = isObject(config?.protocol) ? config.protocol : {};
  const closedTrades = numOrNull(m.closedTrades) ?? 0;
  const minTrades = numOrNull(protocol.minTradesForVerdict);
  const floor = numOrNull(protocol.minBalanceFloorUsd);
  const minEquity = numOrNull(m.minEquityCostBasisUsd);
  const floorBreached = floor !== null && minEquity !== null && minEquity < floor;

  const criteria = [];

  const expectancy = numOrNull(m.expectancyUsdPerTrade);
  const minExpectancy = numOrNull(protocol.minExpectancyUsdPerTrade);
  criteria.push(
    criterion(
      'expectancy_usd_per_trade',
      expectancy,
      minExpectancy,
      expectancy !== null && minExpectancy !== null && expectancy >= minExpectancy,
    ),
  );

  const profitFactor = numOrNull(m.profitFactor);
  const minProfitFactor = numOrNull(protocol.minProfitFactor);
  criteria.push(
    criterion(
      'profit_factor',
      profitFactor,
      minProfitFactor,
      profitFactor === null ? (numOrNull(m.losses) ?? 0) === 0 : minProfitFactor !== null && profitFactor >= minProfitFactor,
    ),
  );

  const rugRate = numOrNull(m.rugRatePercent);
  const maxRugRate = numOrNull(protocol.maxRugRatePercent);
  criteria.push(
    criterion('rug_rate_percent', rugRate, maxRugRate, rugRate !== null && maxRugRate !== null && rugRate <= maxRugRate),
  );

  criteria.push(criterion('balance_floor', minEquity, floor, floor !== null && minEquity !== null && !floorBreached));

  const rentEvents = numOrNull(m.ataRentReleaseEvents);
  criteria.push(
    criterion('ata_rent_release_events', rentEvents, closedTrades, rentEvents === closedTrades, true),
  );

  const unknownPnlTrades = numOrNull(m.unknownPnlTrades) ?? 0;
  criteria.push(criterion('unknown_pnl_trades', unknownPnlTrades, 0, unknownPnlTrades === 0, true));

  const missingRate = numOrNull(m.missingDataRejectRate);
  const maxMissingRate = numOrNull(protocol.maxMissingDataRejectRatePercent);
  criteria.push(
    criterion(
      'missing_data_reject_rate_percent',
      missingRate,
      maxMissingRate,
      maxMissingRate === null || missingRate === null ? missingRate === null : missingRate <= maxMissingRate,
      true,
      true,
    ),
  );

  const appendFailures = numOrNull(m.appendFailures) ?? 0;
  criteria.push(criterion('append_failures', appendFailures, 0, appendFailures === 0, true));

  let verdict = 'PASS';
  if (floorBreached) {
    verdict = 'HARD FAIL';
  } else if (minTrades !== null && closedTrades < minTrades) {
    verdict = 'INCONCLUSIVE';
  } else if (criteria.some((item) => item.informational !== true && item.passed !== true)) {
    verdict = 'FAIL';
  }

  return {
    verdict,
    floorBreached,
    closedTrades,
    minTradesForVerdict: minTrades,
    criteria,
  };
}

// Read one optional JSON state file without throwing
function readStateFile(filePath) {
  if (!isNonEmptyString(filePath) || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Aggregate events.jsonl rows into counts by type
function countEvents(events) {
  const counts = {};
  for (const row of events) {
    const type = isNonEmptyString(row.type) ? row.type.trim() : 'unknown';
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

// Summarize all logs, state and events into one report object
export async function summarize(config, deps = {}) {
  if (!isObject(config) || !isObject(config.paths)) {
    throw new TypeError('summarize requires config with paths');
  }
  const paths = config.paths;
  const dataDir = isNonEmptyString(paths.tradesLog) ? path.dirname(paths.tradesLog) : 'data/paper-scanner';
  const files = {
    trades: paths.tradesLog,
    observations: paths.observationsLog,
    snapshots: paths.snapshotsLog,
    events: path.join(dataDir, 'events.jsonl'),
    state: paths.stateFile,
  };

  const multipliers = outcomeMultipliers(config.exits);
  const outcomeTracker = createOutcomeTracker(multipliers.up, multipliers.down);

  const trades = [];
  const observations = [];
  const rejections = [];
  const securityRows = [];
  const candidateRows = [];
  const events = [];
  const dataQuality = { files: {}, corruptLines: 0, rows: 0 };

  const streams = [
    ['trades', files.trades],
    ['observations', files.observations],
    ['snapshots', files.snapshots],
    ['events', files.events],
  ];
  for (const [name, filePath] of streams) {
    const stats = { rows: 0, corruptLines: 0 };
    try {
      for await (const row of streamJsonl(filePath, stats)) {
        if (name === 'events') {
          events.push(row);
          continue;
        }
        if (name === 'trades') {
          trades.push(row);
          continue;
        }
        if (name === 'snapshots') {
          outcomeTracker.add(row);
          continue;
        }
        const type = rowType(row);
        if (type === 'candidate_check') {
          candidateRows.push(row);
          continue;
        }
        if (type === 'rugcheck_attempt' || type === 'entry_final') continue;
        const kind = classifyObservationRow(row);
        if (kind === 'rejection') rejections.push(row);
        else if (kind === 'security') securityRows.push(row);
        else if (!isNonEmptyString(row.event) || row.event.trim().toLowerCase() === 'discovery') {
          observations.push(row);
        }
      }
    } catch {
      // A read failure stops that file only
    }
    dataQuality.files[name] = { rows: stats.rows, corruptLines: stats.corruptLines };
    dataQuality.corruptLines += stats.corruptLines;
    dataQuality.rows += stats.rows;
  }

  const state = readStateFile(files.state);
  const metrics = buildMetrics({
    trades,
    observations,
    snapshotOutcomes: outcomeTracker.result(),
    rejections,
    securityRows,
    exits: config.exits,
    state,
    eventsByType: countEvents(events),
  });
  const scorecard = evaluateScorecard(metrics, config);
  const funnel = buildFunnel(observations, trades, securityRows, state, candidateRows);

  return {
    generatedAt: isNonEmptyString(deps.nowIso) ? deps.nowIso : null,
    strategyName: config.strategyName ?? null,
    version: config.version ?? null,
    note: CONDITIONAL_NOTE,
    metrics,
    scorecard,
    funnel,
    events,
    dataQuality,
  };
}

// Render a compact text report, always printing the conditional note
export function formatReport(report) {
  if (!isObject(report)) return CONDITIONAL_NOTE;
  const m = isObject(report.metrics) ? report.metrics : {};
  const s = isObject(report.scorecard) ? report.scorecard : {};
  const lines = [];
  lines.push(`generatedAt: ${report.generatedAt ?? 'unknown'}`);
  lines.push(`verdict: ${s.verdict ?? 'INCONCLUSIVE'}`);
  lines.push(`closedTrades: ${m.closedTrades ?? 0}`);
  lines.push(`winRatePercent: ${m.winRatePercent ?? 'unknown'}`);
  lines.push(`totalPnlUsd: ${m.totalPnlUsd ?? 'unknown'}`);
  lines.push(`expectancyUsdPerTrade: ${m.expectancyUsdPerTrade ?? 'unknown'}`);
  lines.push(`profitFactor: ${m.profitFactor ?? 'unknown'}`);
  lines.push(`rugRatePercent: ${m.rugRatePercent ?? 'unknown'}`);
  lines.push(`minEquityCostBasisUsd: ${m.minEquityCostBasisUsd ?? 'unknown'}`);
  lines.push(`maxDrawdownPercent: ${m.maxDrawdownPercent ?? 'unknown'}`);
  lines.push(`missingDataRejectRate: ${m.missingDataRejectRate ?? 'unknown'}`);
  if (isObject(report.funnel?.totals)) {
    for (const [stage, count] of Object.entries(report.funnel.totals)) {
      lines.push(`funnel.${stage}: ${count}`);
    }
  }
  for (const item of Array.isArray(s.criteria) ? s.criteria : []) {
    const note = item.informational === true ? ' informational' : '';
    lines.push(
      `criterion.${item.name}: ${item.passed === true ? 'pass' : 'fail'} (value ${item.value ?? 'unknown'}, threshold ${item.threshold ?? 'unknown'})${note}`,
    );
  }
  lines.push(CONDITIONAL_NOTE);
  return lines.join('\n');
}
