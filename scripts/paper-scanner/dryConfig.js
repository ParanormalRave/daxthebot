import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { numOrNull, isNonEmptyString, round } from './util.js';

const LIVE_CONFIG_PATH = 'data/paper-scanner/config.json';
const FIXTURE_CONFIG_PATH = 'scripts/paper-scanner/config.frozen-v1.json';
const NEW_TOKENS_PER_MINUTE = 30;
const MINUTES_PER_DAY = 24 * 60;
const BYTES_PER_OBSERVATION = 500;
const BYTES_PER_SNAPSHOT = 300;
const BYTES_PER_TRADE = 700;
const DRIFT_SECTIONS = ['paper', 'rug', 'exits', 'entryFilter'];

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Build one flag object
function flag(code, message) {
  return { code, message };
}

// Convert bytes to a rounded mebibyte value
function toMiB(bytes) {
  return round(bytes / (1024 * 1024), 2);
}

// Read a value from the flat config or the nested paper section
function paperNumber(config, key) {
  const direct = numOrNull(config?.paper?.[key]);
  if (direct !== null) return direct;
  return numOrNull(config?.[key]);
}

// Project the cost of one entry at the fallback SOL price
function projectEntryCost(config, solPriceUsd) {
  const tradeSizeUsd = paperNumber(config, 'tradeSizeUsd');
  const ataRentSol = paperNumber(config, 'ataRentSol');
  const networkFeeSol = paperNumber(config, 'swapNetworkFeeSol');
  const dexFeeBps = paperNumber(config, 'dexFeeBps');
  const assumedZero = [];
  if (networkFeeSol === null) assumedZero.push('swapNetworkFeeSol');
  if (dexFeeBps === null) assumedZero.push('dexFeeBps');
  const dexFeeUsd = tradeSizeUsd === null ? null : (tradeSizeUsd * (dexFeeBps ?? 0)) / 10000;
  const networkFeeUsd = (networkFeeSol ?? 0) * solPriceUsd;
  const ataRentUsd = ataRentSol === null ? null : ataRentSol * solPriceUsd;
  if (tradeSizeUsd === null || dexFeeUsd === null || ataRentUsd === null) {
    return null;
  }
  return {
    tradeSizeUsd,
    dexFeeUsd,
    networkFeeUsd,
    ataRentUsd,
    totalUsd: tradeSizeUsd + dexFeeUsd + networkFeeUsd + ataRentUsd,
    assumedZero,
  };
}

// Check whether the starting cash covers the 1st and 2nd position plus the gas buffer
export function checkBudget(config) {
  const startingCashUsd = paperNumber(config, 'startingCashUsd');
  const bufferUsd = paperNumber(config, 'minSolGasBufferUsd');
  const solPriceUsd = paperNumber(config, 'solPriceUsdFallback');
  const maxConcurrentPositions = numOrNull(config?.paper?.maxConcurrentPositions) ?? 1;
  const cost = solPriceUsd === null ? null : projectEntryCost(config, solPriceUsd);

  if (startingCashUsd === null || bufferUsd === null || solPriceUsd === null || cost === null) {
    return {
      solPriceUsd,
      maxConcurrentPositions,
      costPerPositionUsd: null,
      firstPositionAllowed: false,
      secondPositionAllowed: false,
      cashAfterFirstUsd: null,
      cashAfterSecondUsd: null,
      computable: false,
    };
  }

  const cashAfterFirstUsd = startingCashUsd - cost.totalUsd;
  const firstPositionAllowed = cashAfterFirstUsd >= bufferUsd;
  const cashAfterSecondUsd = cashAfterFirstUsd - cost.totalUsd;
  const secondPositionAllowed =
    firstPositionAllowed && maxConcurrentPositions >= 2 && cashAfterSecondUsd >= bufferUsd;

  return {
    solPriceUsd,
    maxConcurrentPositions,
    costPerPositionUsd: round(cost.totalUsd, 6),
    costBreakdownUsd: {
      tradeSizeUsd: cost.tradeSizeUsd,
      dexFeeUsd: round(cost.dexFeeUsd, 6),
      networkFeeUsd: round(cost.networkFeeUsd, 6),
      ataRentUsd: round(cost.ataRentUsd, 6),
    },
    startingCashUsd,
    minSolGasBufferUsd: bufferUsd,
    assumedZeroFees: cost.assumedZero,
    cashAfterFirstUsd: round(cashAfterFirstUsd, 6),
    cashAfterSecondUsd: round(cashAfterSecondUsd, 6),
    firstPositionAllowed,
    secondPositionAllowed,
    computable: true,
  };
}

// Project requests per minute for each host from the discovery and polling cadence
export function projectRequestRates(config, budget) {
  const discoveryIntervalSec = numOrNull(config?.polling?.discoveryIntervalSec) ?? 60;
  const watchlistTickSec = numOrNull(config?.polling?.watchlistTickSec) ?? 15;
  const positionCheckSec = numOrNull(config?.polling?.positionCheckIntervalSec) ?? 15;
  const pages = numOrNull(config?.discovery?.geckoTerminalNewPools?.pages) ?? 1;
  const maxPositions = numOrNull(budget?.maxConcurrentPositions) ?? 1;
  const maxHoldMinutes = numOrNull(config?.exits?.maxHoldMinutes) ?? 45;
  const batchSize = numOrNull(config?.discovery?.dexScreenerBatchSize) ?? 30;

  const discoveryRunsPerMin = discoveryIntervalSec > 0 ? 60 / discoveryIntervalSec : 0;
  const watchlistTicksPerMin = watchlistTickSec > 0 ? 60 / watchlistTickSec : 0;
  const positionChecksPerMin = positionCheckSec > 0 ? 60 / positionCheckSec : 0;

  const geckoTerminalPerMin = pages * discoveryRunsPerMin;
  const dexProfilesPerMin = discoveryRunsPerMin;
  const dexPairsPerMin =
    watchlistTicksPerMin * 1 +
    positionChecksPerMin * Math.max(1, Math.ceil(maxPositions / batchSize));
  const rugCheckPerMin = maxHoldMinutes > 0 ? (maxPositions / maxHoldMinutes) * 60 : NEW_TOKENS_PER_MINUTE;

  return {
    assumptions: {
      newTokensPerMinute: NEW_TOKENS_PER_MINUTE,
      watchlistBatchesPerTick: 1,
      rugCheckBasis: 'entry turnover (maxConcurrentPositions per maxHoldMinutes)',
    },
    hosts: [
      {
        host: 'api.geckoterminal.com',
        requestsPerMinute: round(geckoTerminalPerMin, 4),
        limitPerMinute: numOrNull(config?.rateLimits?.geckoTerminalMaxReqPerMin),
      },
      {
        host: 'api.dexscreener.com',
        requestsPerMinute: round(dexProfilesPerMin + dexPairsPerMin, 4),
        limitPerMinute: numOrNull(config?.rateLimits?.dexScreenerPairsMaxReqPerMin),
      },
      {
        host: 'api.rugcheck.xyz',
        requestsPerMinute: round(rugCheckPerMin, 4),
        limitPerMinute: numOrNull(config?.rateLimits?.rugCheckMaxReqPerMin),
      },
    ],
  };
}

// Estimate daily log volume from the new-token rate and snapshot offsets
export function estimateDisk(config) {
  const snapshotOffsets = Array.isArray(config?.watchlist?.snapshotOffsetsMinutes)
    ? config.watchlist.snapshotOffsetsMinutes.filter((value) => Number.isFinite(value)).length
    : 0;
  const tokensPerDay = NEW_TOKENS_PER_MINUTE * MINUTES_PER_DAY;
  const observationsBytes = tokensPerDay * BYTES_PER_OBSERVATION;
  const snapshotsBytes = tokensPerDay * snapshotOffsets * BYTES_PER_SNAPSHOT;
  const maxTrades = numOrNull(config?.protocol?.maxTrades) ?? 0;
  const maxDays = numOrNull(config?.protocol?.maxDays) ?? 1;
  const tradesPerDay = maxDays > 0 ? maxTrades / maxDays : maxTrades;
  const tradesBytes = tradesPerDay * BYTES_PER_TRADE;
  const totalBytes = observationsBytes + snapshotsBytes + tradesBytes;
  return {
    assumptions: {
      newTokensPerMinute: NEW_TOKENS_PER_MINUTE,
      snapshotOffsetsPerToken: snapshotOffsets,
      bytesPerObservation: BYTES_PER_OBSERVATION,
      bytesPerSnapshot: BYTES_PER_SNAPSHOT,
      bytesPerTrade: BYTES_PER_TRADE,
    },
    observationsMiBPerDay: toMiB(observationsBytes),
    snapshotsMiBPerDay: toMiB(snapshotsBytes),
    tradesMiBPerDay: toMiB(tradesBytes),
    totalMiBPerDay: toMiB(totalBytes),
  };
}

// Collect every finite number in an object keyed by its dotted path
function collectNumbers(value, prefix, out) {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out[prefix] = value;
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    collectNumbers(child, prefix ? `${prefix}.${key}` : key, out);
  }
}

// Compare the numeric leaves of the drift sections between live and fixture config
export function checkDrift(config, fixtureConfig) {
  const differences = [];
  for (const section of DRIFT_SECTIONS) {
    const live = {};
    const fixture = {};
    collectNumbers(config?.[section], section, live);
    collectNumbers(fixtureConfig?.[section], section, fixture);
    const paths = new Set([...Object.keys(live), ...Object.keys(fixture)]);
    for (const path of paths) {
      if (!Object.is(live[path], fixture[path])) {
        differences.push({
          path,
          config: Object.prototype.hasOwnProperty.call(live, path) ? live[path] : null,
          fixture: Object.prototype.hasOwnProperty.call(fixture, path) ? fixture[path] : null,
        });
      }
    }
  }
  return { ok: differences.length === 0, sections: DRIFT_SECTIONS, differences };
}

// Run the budget, rate, disk and fixture-drift checks without network or writes
export function runDryCheck(config, fixtureConfig) {
  if (!isObject(config)) throw new TypeError('runDryCheck requires a config object');
  const flags = [];

  const budget = checkBudget(config);
  if (!budget.computable) {
    flags.push(flag('budget_incomplete', 'Budget cannot be computed: startingCashUsd, minSolGasBufferUsd, solPriceUsdFallback, tradeSizeUsd, ataRentSol, swapNetworkFeeSol or dexFeeBps is missing'));
  } else {
    if (!budget.firstPositionAllowed) {
      flags.push(flag('first_position_unaffordable', `Starting cash ${budget.startingCashUsd} cannot cover one position plus the ${budget.minSolGasBufferUsd} gas buffer`));
    }
    if (!budget.secondPositionAllowed && budget.maxConcurrentPositions >= 2 && budget.firstPositionAllowed) {
      flags.push(flag('second_position_unaffordable', 'maxConcurrentPositions is 2 or more but cash cannot cover the second position plus the gas buffer'));
    }
  }

  const projections = projectRequestRates(config, budget);
  for (const host of projections.hosts) {
    if (host.limitPerMinute !== null && host.requestsPerMinute > host.limitPerMinute) {
      flags.push(flag('rate_limit_projection', `${host.host} projects ${host.requestsPerMinute}/min above the configured ${host.limitPerMinute}/min`));
    }
  }

  const disk = estimateDisk(config);
  const drift = isObject(fixtureConfig) ? checkDrift(config, fixtureConfig) : { ok: true, sections: DRIFT_SECTIONS, differences: [] };
  if (!drift.ok) {
    for (const difference of drift.differences) {
      flags.push(flag('fixture_drift', `${difference.path}: config ${difference.config} vs fixture ${difference.fixture}`));
    }
  }

  return {
    budget,
    projections,
    disk,
    drift,
    flags,
    fatalCount: flags.length,
  };
}

// Render the resolved config summary and every check result as text lines
export function formatDryReport(config, result) {
  const lines = [];
  const paper = isObject(config?.paper) ? config.paper : {};
  lines.push('=== PAPER-SCANNER DRY CONFIG ===');
  lines.push(`strategyName: ${config?.strategyName ?? 'missing'}`);
  lines.push(`version: ${config?.version ?? 'missing'}`);
  lines.push(`mode: ${config?.mode ?? 'missing'}`);
  lines.push(`tradeSizeUsd: ${paper.tradeSizeUsd ?? 'missing'}`);
  lines.push(`startingCashUsd: ${paper.startingCashUsd ?? 'missing'}`);
  lines.push(`minSolGasBufferUsd: ${paper.minSolGasBufferUsd ?? 'missing'}`);
  lines.push(`maxConcurrentPositions: ${paper.maxConcurrentPositions ?? 'missing'}`);
  lines.push(`solPriceUsdFallback: ${paper.solPriceUsdFallback ?? config?.solPriceUsdFallback ?? 'missing'}`);
  lines.push(`tradableDexIds: ${Array.isArray(config?.entryFilter?.tradableDexIds) ? config.entryFilter.tradableDexIds.join(',') : 'missing'}`);
  lines.push(`discoveryPages: ${config?.discovery?.geckoTerminalNewPools?.pages ?? 'missing'}`);

  const b = result.budget;
  lines.push('--- budget at solPriceUsdFallback ---');
  lines.push(`costPerPositionUsd: ${b.costPerPositionUsd ?? 'unknown'}`);
  lines.push(`firstPositionAllowed: ${b.firstPositionAllowed}`);
  lines.push(`secondPositionAllowed: ${b.secondPositionAllowed}`);
  lines.push(`cashAfterFirstUsd: ${b.cashAfterFirstUsd ?? 'unknown'}`);
  lines.push(`cashAfterSecondUsd: ${b.cashAfterSecondUsd ?? 'unknown'}`);

  lines.push('--- projected requests/min ---');
  for (const host of result.projections.hosts) {
    const limit = host.limitPerMinute === null ? 'no limit' : host.limitPerMinute;
    const state = host.limitPerMinute !== null && host.requestsPerMinute > host.limitPerMinute ? 'FLAG' : 'ok';
    lines.push(`${host.host}: ${host.requestsPerMinute} (limit ${limit}) ${state}`);
  }

  lines.push('--- estimated disk/day ---');
  lines.push(`observationsMiBPerDay: ${result.disk.observationsMiBPerDay}`);
  lines.push(`snapshotsMiBPerDay: ${result.disk.snapshotsMiBPerDay}`);
  lines.push(`tradesMiBPerDay: ${result.disk.tradesMiBPerDay}`);
  lines.push(`totalMiBPerDay: ${result.disk.totalMiBPerDay}`);

  lines.push('--- fixture drift ---');
  if (result.drift.ok) {
    lines.push(`no numeric drift in ${result.drift.sections.join(', ')}`);
  } else {
    for (const difference of result.drift.differences) {
      lines.push(`${difference.path}: config ${difference.config} vs fixture ${difference.fixture}`);
    }
  }

  lines.push('--- flags ---');
  if (result.flags.length === 0) {
    lines.push('none');
  } else {
    for (const item of result.flags) lines.push(`${item.code}: ${item.message}`);
  }
  return lines.join('\n');
}

// Load the live config and the frozen fixture, print the report and set the exit code
export async function main() {
  const { config } = loadConfig(LIVE_CONFIG_PATH);
  const { config: fixtureConfig } = loadConfig(FIXTURE_CONFIG_PATH);
  const result = runDryCheck(config, fixtureConfig);
  console.log(formatDryReport(config, result));
  console.log(`fixture source: ${FIXTURE_CONFIG_PATH}`);
  if (result.fatalCount > 0) process.exitCode = 1;
  return result;
}

// Run only when this file is executed directly, never on import
const invokedDirectly =
  Array.isArray(process.argv) &&
  isNonEmptyString(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[DRY-CONFIG] ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
