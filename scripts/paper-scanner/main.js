import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, findUnknownKeys } from './config.js';
import { createHttp } from './http.js';
import { createLogger } from './logger.js';
import {
  createInitialState,
  loadState,
  saveState,
  checkResumeHash,
  pruneDedupe,
  bump,
  recordEquity,
} from './state.js';
import { runDiscovery } from './discovery.js';
import {
  dueMints,
  groupPairsByMint,
  updateWatchlist,
  addEntry,
  pruneInactive,
  recordSnapshots,
  markInPosition,
  markClosed,
} from './watchlist.js';
import { evaluateEntryFilter } from './filters.js';
import { checkSecurity, shouldSaveRaw } from './security.js';
import {
  canAfford,
  computeBuyFill,
  computeSellFill,
  computeRugFill,
  openPosition,
  evaluateExits,
  closeFraction,
  equityPoint,
  checkRentInvariant,
} from './paperEngine.js';
import { summarize } from './summarize.js';
import { runSelftest } from './selftest.js';
import { main as dryConfigMain } from './dryConfig.js';
import {
  numOrNull,
  positiveOrNull,
  isNonEmptyString,
  round,
  sleep,
  atomicWriteJson,
} from './util.js';

const CONFIG_PATH = 'data/paper-scanner/config.json';
const BASE_TICK_MS = 1000;
const STATUS_WRITE_MS = 60000;
const API_WINDOW_MS = 15 * 60000;
const FORCE_EXIT_MS = 5000;
const MAX_BATCH = 30;
const DEDUPE_EXTRA_MINUTES = 360;
const DEDUPE_CAP_MULTIPLIER = 3;
const MS_PER_MINUTE = 60000;
const MS_PER_DAY = 86400000;
const OUTBOX_TEXT = 'NONE';

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Return a trimmed non-empty string or null
function trimmedOrNull(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

// Return an ISO string for a millisecond timestamp
function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

// Return a deep copy of a JSON-safe state object
function cloneState(state) {
  if (typeof structuredClone === 'function') return structuredClone(state);
  return JSON.parse(JSON.stringify(state));
}

// Split a list into chunks of at most size items
function chunkArray(list, size) {
  const rows = [];
  for (let i = 0; i < list.length; i += size) rows.push(list.slice(i, i + size));
  return rows;
}

// Return a fresh set of per-tick counters
function emptyCounts() {
  return { observations: 0, tracked: 0, dropped: 0, apiCalls: 0, apiFailures: 0 };
}

// Increment one named key of a rejection map
function incrementMap(map, key) {
  if (!isObject(map) || !isNonEmptyString(key)) return;
  const name = key.trim();
  map[name] = (numOrNull(map[name]) ?? 0) + 1;
}

// Return the total number of dedupe entries held in state
function dedupeSize(state) {
  const mints = isObject(state?.dedupe?.mints) ? Object.keys(state.dedupe.mints).length : 0;
  const pools = isObject(state?.dedupe?.pools) ? Object.keys(state.dedupe.pools).length : 0;
  return mints + pools;
}

// Return the number of open paper positions
function openPositionCount(state) {
  return isObject(state?.positions) ? Object.keys(state.positions).length : 0;
}

// Classify a dex id by lowercasing and stripping non-alphanumerics (never used for addresses)
function classifyDexId(value) {
  const raw = trimmedOrNull(value);
  return raw === null ? null : raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Return the Gecko dex id to record when it belongs to the launchpad list, else null
function launchpadDexIdFor(observation, config) {
  const dexId = trimmedOrNull(observation?.geckoDexId);
  if (dexId === null) return null;
  const classified = classifyDexId(dexId);
  const listed = Array.isArray(config?.watchlist?.launchpadDexIdsRecordOnly)
    ? config.watchlist.launchpadDexIdsRecordOnly
    : [];
  for (const item of listed) {
    if (classifyDexId(item) === classified) return dexId;
  }
  return null;
}

// Return the pair whose pairAddress matches exactly, or null
function matchPositionPair(pairs, pairAddress) {
  const target = trimmedOrNull(pairAddress);
  if (target === null) return null;
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!isObject(pair)) continue;
    if (trimmedOrNull(pair.pairAddress) === target) return pair;
  }
  return null;
}

// Add market context to a row without overwriting non-null values already present
function withMarketFields(fields, sol, nowMs) {
  const row = isObject(fields) ? { ...fields } : {};
  const context = {
    solPriceUsd: numOrNull(sol?.solPriceUsd),
    solChange1hPct: numOrNull(sol?.solChange1hPct),
    solChange24hPct: numOrNull(sol?.solChange24hPct),
    utcHour: new Date(nowMs).getUTCHours(),
  };
  for (const [key, value] of Object.entries(context)) {
    if (row[key] === null || row[key] === undefined) row[key] = value;
  }
  return row;
}

// Return a text file path beside the configured summary file
function outputFilePath(config, name) {
  const dir = path.dirname(config.paths.summaryFile);
  return path.join(dir, name);
}

// Write text atomically with a temporary file and rename
function writeTextAtomic(filePath, text, serial) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${serial}.tmp`;
  fs.writeFileSync(tempPath, text, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// Parse CLI flags, throwing on any unknown flag
export function parseFlags(argv) {
  const args = Array.isArray(argv) ? argv.slice(2) : [];
  const flags = {
    selftest: false,
    dryConfig: false,
    once: false,
    acceptConfigChange: false,
  };
  for (const arg of args) {
    if (arg === '--selftest') flags.selftest = true;
    else if (arg === '--dry-config') flags.dryConfig = true;
    else if (arg === '--once') flags.once = true;
    else if (arg === '--accept-config-change') flags.acceptConfigChange = true;
    else throw new Error(`unknown flag: ${arg}`);
  }
  return flags;
}

// Return the CLI usage text
function usageText() {
  return [
    'Usage: node scripts/paper-scanner/main.js [options]',
    '  --selftest              run the self-test suite and exit',
    '  --dry-config            run the dry config check and exit',
    '  --once                  run exactly one tick on a copy of state, write nothing',
    '  --accept-config-change  accept a changed config hash and keep state',
  ].join('\n');
}

// Print one PASS/FAIL line per self-test scenario plus a summary
function printSelftest(result) {
  console.log('=== PAPER-SCANNER SELF-TEST SUITE ===');
  const rows = Array.isArray(result?.results) ? result.results : [];
  for (const row of rows) {
    console.log(`[${row.ok === true ? 'PASS' : 'FAIL'}] ${row.name}`);
    if (row.ok !== true && isNonEmptyString(row.detail)) console.log(`  Detail: ${row.detail}`);
  }
  console.log(`${result?.passed ?? 0}/${result?.total ?? 0} passed, ${result?.failed ?? 0} failed`);
}

// Build a logger that prints rows to the console and never writes files
function createConsoleLogger() {
  const write = (fields) => {
    try {
      console.log(JSON.stringify(fields));
    } catch {
      // Console output is best effort
    }
  };
  return {
    logObservation: write,
    logSnapshot: write,
    logTrade: write,
    logRugSample: write,
    logFatal: (message, error) => console.error(`[PAPER-SCANNER] ${message}`, error ?? ''),
    close: () => {},
    getStats: () => ({ appendFailures: 0, lastAppendError: null, rowsWritten: 0 }),
  };
}

// Build the scanner around injected dependencies and state
export async function createScanner(deps = {}) {
  const config = deps.config;
  const configHash = deps.configHash;
  const sourceHttp = deps.http;
  const sourceLogger = deps.logger;
  const statePath = deps.statePath;
  const once = deps.once === true;
  const acceptConfigChange = deps.acceptConfigChange === true;
  const print = typeof deps.print === 'function' ? deps.print : () => {};
  const nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : () => 0;
  const sleepFn = typeof deps.sleepFn === 'function' ? deps.sleepFn : async () => {};

  if (!isObject(config)) throw new TypeError('createScanner requires a config object');
  if (!isNonEmptyString(configHash)) throw new TypeError('createScanner requires a configHash');
  if (!isObject(sourceHttp)) throw new TypeError('createScanner requires an http client');
  if (!isObject(sourceLogger)) throw new TypeError('createScanner requires a logger');
  if (!isNonEmptyString(statePath)) throw new TypeError('createScanner requires a statePath');

  const retryGapSec = numOrNull(config.security?.retryMinGapSec);
  const maxUnavailableRetries = numOrNull(config.security?.maxUnavailableRetries);
  const rejectedRecheckMinutes = numOrNull(config.security?.rejectedRecheckMinutes);
  const fallbackSolPrice =
    numOrNull(config.paper?.solPriceUsdFallback) ?? numOrNull(config.solPriceUsdFallback);

  let state = loadState(statePath);
  if (state === null) {
    state = createInitialState(config, configHash, isoFromMs(nowFn()));
  } else if (once) {
    state = cloneState(state);
  }
  if (!isObject(state.counters)) state.counters = {};
  if (!isObject(state.entryRejectionsByRule)) state.entryRejectionsByRule = {};
  if (!isObject(state.securityRejectionsByReason)) state.securityRejectionsByReason = {};

  const hashChanged = state.configHash !== configHash;
  checkResumeHash(state, configHash, acceptConfigChange, isoFromMs(nowFn()));

  const unknownKeys = findUnknownKeys(config);
  print(`paper-scanner ${config.version ?? 'unknown'} | mode ${config.mode}`);
  print(`configHash ${configHash.slice(0, 12)}`);
  print(`tradeSizeUsd ${config.paper?.tradeSizeUsd ?? 'unknown'}`);
  print(`unknownKeys ${unknownKeys.length === 0 ? 'NONE' : unknownKeys.join(', ')}`);
  if (hashChanged) {
    print('WARNING: config hash changed and was accepted; existing state was preserved.');
  }

  const statusPath = outputFilePath(config, 'status.txt');
  const outboxPath = outputFilePath(config, 'outbox.txt');
  let serial = 0;
  let stopped = false;
  let tickPromise = null;
  let shutdownPromise = null;
  let tickCounts = emptyCounts();
  let lastStatusAtMs = null;
  let lastDiscoveryAtMs = null;
  let lastPositionCheckAtMs = null;
  let tickContext = { nowMs: 0, sol: null, logger: null };
  const dueAt = { positionCheck: -Infinity, watchlist: -Infinity, discovery: -Infinity };
  const apiEvents = [];
  const candidateSignatures = new Map();

  // Record a state-saving failure without throwing
  function persist(nowMs) {
    if (once) return;
    try {
      saveState(statePath, state, isoFromMs(nowMs));
    } catch {
      bump(state, 'stateSaveFailures');
    }
  }

  // Copy the logger's append failures into state counters
  function syncAppendFailures() {
    if (typeof sourceLogger.getStats !== 'function') return;
    const stats = sourceLogger.getStats();
    const failures = numOrNull(stats?.appendFailures);
    if (failures !== null) state.counters.appendFailures = failures;
  }

  // Record one main-issued API result in the 15-minute ring and tick counters
  function recordApi(ok) {
    tickCounts.apiCalls += 1;
    if (!ok) tickCounts.apiFailures += 1;
    apiEvents.push({ atMs: nowFn(), ok });
    const cutoff = nowFn() - API_WINDOW_MS;
    while (apiEvents.length > 0 && apiEvents[0].atMs < cutoff) apiEvents.shift();
  }

  // Wrap one http method so every call is counted without changing its result
  function wrapHttpMethod(name) {
    return async (...args) => {
      let result = null;
      try {
        result = await sourceHttp[name](...args);
      } catch (err) {
        recordApi(false);
        throw err;
      }
      recordApi(isObject(result) && result.ok === true);
      return result;
    };
  }

  const wrappedHttp = {
    geckoNewPools: wrapHttpMethod('geckoNewPools'),
    dexProfiles: wrapHttpMethod('dexProfiles'),
    dexTokens: wrapHttpMethod('dexTokens'),
    rugCheckReport: wrapHttpMethod('rugCheckReport'),
    solPriceUsd: async () => {
      if (tickContext.sol !== null) return { ...tickContext.sol };
      return fetchSolContext();
    },
  };

  // Return the current 15-minute API counts
  function apiStats(nowMs) {
    const cutoff = nowMs - API_WINDOW_MS;
    while (apiEvents.length > 0 && apiEvents[0].atMs < cutoff) apiEvents.shift();
    const total = apiEvents.length;
    const failures = apiEvents.filter((event) => event.ok !== true).length;
    return {
      requests: total,
      failures,
      percent: total === 0 ? null : round((failures / total) * 100, 4),
    };
  }

  // Read one SOL context for the tick, falling back to config when needed
  async function fetchSolContext() {
    let raw = null;
    try {
      raw = await sourceHttp.solPriceUsd();
    } catch {
      raw = null;
    }
    return {
      solPriceUsd: numOrNull(raw?.solPriceUsd) ?? fallbackSolPrice,
      solChange1hPct: numOrNull(raw?.solChange1hPct),
      solChange24hPct: numOrNull(raw?.solChange24hPct),
    };
  }

  // Build a logger that appends market context to observation, snapshot and trade rows
  function makeMarketLogger(sol, nowMs) {
    const wrap = (method) => (fields) => sourceLogger[method](withMarketFields(fields, sol, nowMs));
    return {
      logObservation: wrap('logObservation'),
      logSnapshot: wrap('logSnapshot'),
      logTrade: wrap('logTrade'),
      logRugSample: (fields) => sourceLogger.logRugSample(fields),
      logFatal: (message, error) => sourceLogger.logFatal?.(message, error),
      getStats: () => sourceLogger.getStats?.(),
    };
  }

  // Render the fixed status.txt lines from state and config
  function statusText(nowMs, status, stopReasonValue) {
    const equity = equityPoint(state);
    const api = apiStats(nowMs);
    const numberText = (value, decimals) => {
      const numeric = numOrNull(value);
      return numeric === null ? 'unknown' : String(decimals === null ? numeric : round(numeric, decimals));
    };
    const lines = [
      `generatedAt: ${isoFromMs(nowMs)}`,
      `version: ${config.version ?? 'unknown'}`,
      `configHashShort: ${configHash.slice(0, 12)}`,
      `cashUsd: ${numberText(state.cashUsd, 6)}`,
      `equityUsd: ${numberText(equity.equityCostBasisUsd, 6)}`,
      `equityCostBasisUsd: ${numberText(equity.equityCostBasisUsd, 6)}`,
      `equityMarkUsd: ${numberText(equity.equityMarkUsd, 6)}`,
      `openPositions: ${openPositionCount(state)}`,
      `closedTrades: ${numOrNull(state.closedTrades) ?? 0}`,
      `watchlistSize: ${Object.keys(isObject(state.watchlist) ? state.watchlist : {}).length}`,
      `lastDiscoveryAt: ${lastDiscoveryAtMs === null ? 'unknown' : isoFromMs(lastDiscoveryAtMs)}`,
      `lastPositionCheckAt: ${lastPositionCheckAtMs === null ? 'unknown' : isoFromMs(lastPositionCheckAtMs)}`,
      `appendFailures: ${numOrNull(state.counters?.appendFailures) ?? 0}`,
      `apiRequestsLast15m: ${api.requests}`,
      `apiFailuresLast15m: ${api.failures}`,
      `apiFailurePercentLast15m: ${api.percent === null ? 'unknown' : api.percent}`,
      `runStartedAt: ${isNonEmptyString(state.runStartedAt) ? state.runStartedAt : 'unknown'}`,
      `maxTrades: ${numberText(config.protocol?.maxTrades, null)}`,
      `maxDays: ${numberText(config.protocol?.maxDays, null)}`,
      `status: ${status}`,
      `stopReason: ${stopReasonValue}`,
    ];
    return `${lines.join('\n')}\n`;
  }

  // Write status.txt atomically unless running in --once mode
  function writeStatus(nowMs, status, stopReasonValue) {
    if (once) return;
    try {
      serial += 1;
      writeTextAtomic(statusPath, statusText(nowMs, status, stopReasonValue), serial);
    } catch {
      bump(state, 'statusWriteFailures');
    }
  }

  // Write outbox.txt as exactly NONE unless running in --once mode
  function writeOutbox() {
    if (once) return;
    try {
      serial += 1;
      writeTextAtomic(outboxPath, OUTBOX_TEXT, serial);
    } catch {
      bump(state, 'outboxWriteFailures');
    }
  }

  // Return true when a scheduler task is due
  function isDue(task, nowMs, intervalSec) {
    const interval = numOrNull(intervalSec);
    const intervalMs = interval === null || interval < 0 ? 0 : interval * 1000;
    return nowMs >= dueAt[task] + intervalMs;
  }

  // Return the active protocol stop reason, or NONE
  function currentStopReason(nowMs) {
    const maxTrades = numOrNull(config.protocol?.maxTrades);
    if (maxTrades !== null && (numOrNull(state.closedTrades) ?? 0) >= maxTrades) return 'MAX_TRADES';
    const maxDays = numOrNull(config.protocol?.maxDays);
    const startedMs = Date.parse(state.runStartedAt);
    if (maxDays !== null && Number.isFinite(startedMs) && nowMs - startedMs >= maxDays * MS_PER_DAY) {
      return 'MAX_DAYS';
    }
    const floor = numOrNull(config.protocol?.minBalanceFloorUsd);
    if (floor !== null && equityPoint(state).equityCostBasisUsd < floor) return 'BALANCE_FLOOR';
    return 'NONE';
  }

  // Order due mints with amm_candidate entries first, then by nextPollAtMs
  function orderDueMints(mints) {
    return [...mints].sort((left, right) => {
      const a = state.watchlist?.[left];
      const b = state.watchlist?.[right];
      const aPriority = a?.state === 'amm_candidate' ? 0 : 1;
      const bPriority = b?.state === 'amm_candidate' ? 0 : 1;
      if (aPriority !== bPriority) return aPriority - bPriority;
      return (numOrNull(a?.nextPollAtMs) ?? 0) - (numOrNull(b?.nextPollAtMs) ?? 0);
    });
  }

  // Log candidate_check only when the mint's result signature changes
  function logCandidateCheck(entry, mint, pair, filter) {
    const security = isObject(entry.security) ? entry.security : {};
    const reasons = Array.isArray(security.reasons) ? security.reasons : [];
    const failedRules = Array.isArray(filter.failedRules) ? filter.failedRules : [];
    const signature = [
      mint,
      filter.passed === true,
      [...failedRules].sort().join(','),
      security.status ?? 'none',
      [...reasons].sort().join(','),
    ].join('|');
    if (candidateSignatures.get(mint) === signature) return;
    candidateSignatures.set(mint, signature);
    tickContext.logger.logObservation({
      event: 'candidate_check',
      mint,
      discoverySource: trimmedOrNull(entry.firstSource),
      dexId: trimmedOrNull(pair?.dexId),
      passed: filter.passed === true,
      failedRules,
      securityStatus: security.status ?? 'none',
      reasons,
    });
  }

  // Run the M1 security state machine and return the resulting status
  async function runSecurityFlow(entry, pair, nowMs) {
    if (retryGapSec === null || maxUnavailableRetries === null || rejectedRecheckMinutes === null) {
      return { status: 'unavailable', attempted: false, unavailable: true };
    }
    const security = isObject(entry.security) ? entry.security : {};
    entry.security = security;
    if (!Array.isArray(security.reasons)) security.reasons = [];
    if (numOrNull(security.attempts) === null) security.attempts = 0;
    if (numOrNull(security.nextAttemptAtMs) === null) security.nextAttemptAtMs = 0;
    if (!isNonEmptyString(security.status)) security.status = 'none';

    const recheckMs = rejectedRecheckMinutes * MS_PER_MINUTE;
    const dexId = trimmedOrNull(pair?.dexId);
    const pairAddress = trimmedOrNull(pair?.pairAddress);

    if (security.status === 'failed_final') {
      return { status: 'failed_final', attempted: false, unavailable: true };
    }
    if (security.status === 'passed') {
      const checkedAtMs = numOrNull(security.checkedAtMs);
      if (checkedAtMs !== null && nowMs - checkedAtMs < recheckMs) {
        return { status: 'passed', attempted: false, unavailable: false };
      }
    }
    if ((numOrNull(security.nextAttemptAtMs) ?? 0) > nowMs) {
      return {
        status: security.status,
        attempted: false,
        unavailable: security.status === 'unavailable',
      };
    }

    const logAttempt = (status, attempts, errorClass) => {
      tickContext.logger.logObservation({
        event: 'rugcheck_attempt',
        mint: entry.mint,
        pairAddress,
        dexId,
        status,
        attempts,
        errorClass,
      });
    };

    let response = null;
    try {
      response = await wrappedHttp.rugCheckReport(entry.mint);
    } catch {
      response = { ok: false, error: 'NETWORK' };
    }
    bump(state, 'securityChecks');

    if (!isObject(response) || response.ok !== true) {
      const attempts = (numOrNull(security.attempts) ?? 0) + 1;
      security.attempts = attempts;
      security.checkedAtMs = nowMs;
      security.reasons = [];
      if (attempts >= maxUnavailableRetries + 1) {
        security.status = 'failed_final';
        security.nextAttemptAtMs = Number.MAX_SAFE_INTEGER;
      } else {
        security.status = 'unavailable';
        security.nextAttemptAtMs = nowMs + retryGapSec * 1000;
      }
      bump(state, 'securityUnavailable');
      logAttempt(security.status, attempts, isNonEmptyString(response?.error) ? response.error : null);
      return { status: security.status, attempted: true, unavailable: true };
    }

    const report = response.data;
    if (shouldSaveRaw(state, config)) {
      tickContext.logger.logRugSample({
        event: 'rugcheck_sample',
        mint: entry.mint,
        pairAddress,
        dexId,
        report,
      });
      bump(state, 'rugCheckRawReportsSaved');
    }

    let result = null;
    try {
      result = checkSecurity(report, config, { dexId, pairAddress });
    } catch {
      result = { passed: false, reasons: ['security_parse_error'] };
    }

    security.attempts = 0;
    security.checkedAtMs = nowMs;
    if (result.passed === true) {
      security.status = 'passed';
      security.reasons = [];
      bump(state, 'securityPassed');
    } else {
      const reasons = Array.isArray(result.reasons)
        ? result.reasons.filter((reason) => isNonEmptyString(reason)).map((reason) => reason.trim())
        : [];
      security.status = 'rejected';
      security.reasons = reasons;
      for (const reason of reasons) incrementMap(state.securityRejectionsByReason, reason);
    }
    security.nextAttemptAtMs = nowMs + recheckMs;
    logAttempt(security.status, 0, null);
    return { status: security.status, attempted: true, unavailable: false };
  }

  // Evaluate one ready candidate through filter, affordability, security and entry
  async function evaluateCandidate(mint, pair, nowMs, sol) {
    const solPrice = positiveOrNull(sol?.solPriceUsd);
    if (solPrice === null) return;
    if (currentStopReason(nowMs) !== 'NONE') return;
    const entry = isObject(state.watchlist) ? state.watchlist[mint] : null;
    if (!isObject(entry)) return;

    // Market-regime pause: no new entries while SOL is falling (unknown SOL change does not block)
    const minSol1h = numOrNull(config.entryFilter?.minSolChange1hPct);
    const sol1h = numOrNull(sol?.solChange1hPct);
    if (minSol1h !== null && sol1h !== null && sol1h < minSol1h) {
      bump(state, 'solTrendPausedEvaluations');
      return;
    }

    const filter = evaluateEntryFilter(pair, config, nowMs);
    bump(state, 'candidateEvaluations');
    const failedRules = Array.isArray(filter.failedRules) ? filter.failedRules : [];
    for (const rule of failedRules) incrementMap(state.entryRejectionsByRule, rule);

    let missingData = filter.missingData === true;
    let securityStatus = isObject(entry.security) ? entry.security.status ?? 'none' : 'none';

    if (filter.passed === true && canAfford(state, config, mint, solPrice)) {
      const security = await runSecurityFlow(entry, pair, nowMs);
      securityStatus = security.status;
      if (security.unavailable === true) missingData = true;
    }
    if (missingData) bump(state, 'candidateEvaluationsMissingData');

    logCandidateCheck(entry, mint, pair, filter);

    if (filter.passed !== true) return;
    if (securityStatus !== 'passed') return;
    if (currentStopReason(nowMs) !== 'NONE') return;
    if (!canAfford(state, config, mint, solPrice)) return;

    const prices = Array.isArray(entry.recentPrices) ? entry.recentPrices : [];
    if (prices.length === 0) return;
    const liquidityUsd = numOrNull(pair?.liquidity?.usd);
    const fill = computeBuyFill(prices, liquidityUsd, config.paper.tradeSizeUsd, config, solPrice);
    if (fill === null) return;

    const position = openPosition(state, mint, pair.pairAddress, fill, liquidityUsd, nowMs);
    position.discoverySource = trimmedOrNull(entry.firstSource);
    position.dexId = trimmedOrNull(pair?.dexId);
    try {
      markInPosition(state, mint, nowMs);
    } catch (err) {
      bump(state, 'entryStateErrors');
      tickContext.logger.logFatal(
        'markInPosition failed',
        isNonEmptyString(err?.name) ? err.name : 'Error',
      );
    }

    tickContext.logger.logTrade({
      event: 'entry',
      positionId: `${mint}:${nowMs}`,
      mint,
      pairAddress: trimmedOrNull(position.pairAddress),
      discoverySource: position.discoverySource,
      dexId: position.dexId,
      fillPrice: fill.fillPrice,
      liquidityUsd,
      cashDebitUsd: fill.cashDebit,
      costBasisUsd: fill.costBasisUsd,
    });
    syncAppendFailures();
    recordEquity(state, equityPoint(state), isoFromMs(nowMs));
    persist(nowMs);
  }

  // Run one watchlist cycle in chunks until nothing is due or the deadline passes
  async function runWatchlistCycle(nowMs, sol) {
    const configuredBatch = numOrNull(config.discovery?.dexScreenerBatchSize);
    const batch =
      configuredBatch !== null && Number.isInteger(configuredBatch) && configuredBatch > 0
        ? Math.min(MAX_BATCH, configuredBatch)
        : MAX_BATCH;
    const tickSec = numOrNull(config.polling?.watchlistTickSec);
    const deadline = nowMs + (tickSec !== null && tickSec > 0 ? tickSec * 1000 : 0);
    const processed = new Set();
    let changed = false;

    for (;;) {
      let due = [];
      try {
        due = dueMints(state, config, nowMs, Number.MAX_SAFE_INTEGER);
      } catch {
        break;
      }
      const ordered = orderDueMints(due).filter((mint) => !processed.has(mint));
      if (ordered.length === 0) break;
      const chunk = ordered.slice(0, batch);
      for (const mint of chunk) processed.add(mint);

      let response = null;
      try {
        response = await wrappedHttp.dexTokens(chunk);
      } catch {
        response = { ok: false };
      }
      const results = groupPairsByMint(chunk, response);
      let candidates = [];
      try {
        candidates = updateWatchlist(state, config, nowMs, results, {
          logSnapshot: tickContext.logger.logSnapshot,
        });
      } catch {
        bump(state, 'watchlistErrors');
      }
      changed = true;
      for (const candidate of candidates) {
        try {
          await evaluateCandidate(candidate.mint, candidate.pair, nowMs, sol);
        } catch {
          bump(state, 'candidateErrors');
        }
      }
      if (nowFn() >= deadline) break;
    }
    return changed;
  }

  // Run one discovery cycle plus the housekeeping that belongs to it
  async function runDiscoveryCycle(nowMs) {
    const dedupeBefore = dedupeSize(state);
    const result = await runDiscovery(state, config, wrappedHttp, {
      nowFn: () => nowMs,
      sleepFn,
      logObservation: tickContext.logger.logObservation,
    });
    const observations = Array.isArray(result?.observations) ? result.observations : [];
    tickCounts.observations = observations.length;
    tickCounts.tracked = Array.isArray(result?.trackedMints) ? result.trackedMints.length : 0;
    tickCounts.dropped = observations.filter((row) => row.tracked === false).length;

    for (const row of observations) {
      if (row.tracked !== true) continue;
      addEntry(state, config, row.mint, row.discoverySource, nowMs, {
        launchpadDexId: launchpadDexIdFor(row, config),
      });
    }

    const ttlMinutes = numOrNull(config.watchlist?.launchpadTtlMinutes);
    const maxTracked = numOrNull(config.watchlist?.maxTrackedConcurrently);
    if (ttlMinutes !== null && maxTracked !== null) {
      const ttlMs = (ttlMinutes + DEDUPE_EXTRA_MINUTES) * MS_PER_MINUTE;
      const hardCap = DEDUPE_CAP_MULTIPLIER * maxTracked;
      if (ttlMs > 0 && hardCap > 0) pruneDedupe(state, nowMs, ttlMs, hardCap);
    }

    const finals = pruneInactive(state, nowMs);
    for (const row of finals) tickContext.logger.logObservation(row);
    lastDiscoveryAtMs = nowMs;
    return observations.length > 0 || finals.length > 0 || dedupeSize(state) !== dedupeBefore;
  }

  // Run one position check, skipping the tick on any API failure
  async function runPositionCheck(nowMs, sol) {
    const mints = isObject(state.positions) ? Object.keys(state.positions) : [];
    if (mints.length === 0) {
      lastPositionCheckAtMs = nowMs;
      return;
    }
    const configuredBatch = numOrNull(config.discovery?.dexScreenerBatchSize);
    const batch =
      configuredBatch !== null && Number.isInteger(configuredBatch) && configuredBatch > 0
        ? Math.min(MAX_BATCH, configuredBatch)
        : MAX_BATCH;
    const solPrice = positiveOrNull(sol?.solPriceUsd);

    for (const chunk of chunkArray(mints, batch)) {
      let response = null;
      try {
        response = await wrappedHttp.dexTokens(chunk);
      } catch {
        response = { ok: false };
      }
      if (!isObject(response) || response.ok !== true || !Array.isArray(response.data)) {
        bump(state, 'positionCheckFailures');
        continue;
      }
      const grouped = groupPairsByMint(chunk, response);

      for (const mint of chunk) {
        const current = state.positions[mint];
        if (!isObject(current)) continue;
        try {
          const result = grouped[mint];
          const pairs = isObject(result) && Array.isArray(result.pairs) ? result.pairs : [];
          const pair = matchPositionPair(pairs, current.pairAddress);
          const obs = {
            pairPresent: pair !== null,
            priceUsd: pair === null ? null : numOrNull(pair.priceUsd),
            liquidityUsd: pair === null ? null : numOrNull(pair.liquidity?.usd),
            priceChangeM5: pair === null ? null : numOrNull(pair.priceChange?.m5),
          };

          const evaluated = evaluateExits(current, obs, nowMs, config);
          const updated = evaluated.position;
          state.positions[mint] = updated;

          try {
            if (evaluated.decision.type === 'HOLD_UNKNOWN') {
              bump(state, 'transientBadLiquidityReadings');
            }
            if (evaluated.decision.type !== 'EXIT') continue;

            const decision = evaluated.decision;
            const liquidity = numOrNull(obs.liquidityUsd);
            if (decision.exitKind !== 'RUG' && !(liquidity !== null && liquidity > 0)) continue;
            if (solPrice === null) continue;

            let fill = null;
            if (decision.exitKind === 'RUG') {
              fill = computeRugFill(updated.costBasisRemainingUsd, config, solPrice);
            } else {
              fill = computeSellFill(
                updated.qtyRemaining * decision.fraction,
                updated.priceHistory,
                liquidity,
                decision.exitKind,
                config,
                solPrice,
              );
            }
            if (!isObject(fill)) continue;

            const closed = closeFraction(
              state,
              updated,
              decision.fraction,
              fill,
              decision.reason,
              isoFromMs(nowMs),
            );
            const entry = isObject(state.watchlist) ? state.watchlist[mint] : null;
            tickContext.logger.logTrade({
              event: closed.isFullClose === true ? 'exit' : 'partial_exit',
              positionId: `${mint}:${updated.entryAtMs}`,
              mint,
              pairAddress:
                trimmedOrNull(updated.pairAddress) ?? trimmedOrNull(entry?.ammPair?.pairAddress),
              discoverySource:
                trimmedOrNull(updated.discoverySource) ?? trimmedOrNull(entry?.firstSource),
              dexId: trimmedOrNull(updated.dexId) ?? trimmedOrNull(entry?.ammPair?.dexId),
              exitReason: decision.reason,
              fraction: decision.fraction,
              proceedsUsd: round(closed.proceeds, 6),
              pnlUsd: round(closed.pnlUsd, 6),
            });

            if (closed.isFullClose === true) {
              try {
                markClosed(state, mint, nowMs);
              } catch {
                // An entry that is already inactive needs no second transition
              }
            }
            syncAppendFailures();
            checkRentInvariant(state);
            recordEquity(state, equityPoint(state), isoFromMs(nowMs));
            persist(nowMs);
          } finally {
            try {
              recordSnapshots(state, config, mint, pair, nowMs, tickContext.logger.logSnapshot);
            } catch {
              bump(state, 'snapshotErrors');
            }
          }
        } catch {
          bump(state, 'positionErrors');
        }
      }
    }
    lastPositionCheckAtMs = nowMs;
  }

  // Run one scheduled tick in the fixed task order
  async function doTick() {
    if (stopped) return { complete: false, reason: null, counts: emptyCounts(), renderedStatus: null };
    const nowMs = nowFn();
    tickCounts = emptyCounts();
    const sol = await fetchSolContext();
    tickContext = { nowMs, sol, logger: makeMarketLogger(sol, nowMs) };

    if (isDue('positionCheck', nowMs, config.polling?.positionCheckIntervalSec)) {
      try {
        await runPositionCheck(nowMs, sol);
      } catch {
        bump(state, 'positionCheckErrors');
      }
      dueAt.positionCheck = nowMs;
    }

    if (isDue('watchlist', nowMs, config.polling?.watchlistTickSec)) {
      let changed = false;
      try {
        changed = await runWatchlistCycle(nowMs, sol);
      } catch {
        bump(state, 'watchlistErrors');
      }
      dueAt.watchlist = nowMs;
      if (changed) persist(nowMs);
    }

    if (isDue('discovery', nowMs, config.polling?.discoveryIntervalSec)) {
      let changed = false;
      try {
        changed = await runDiscoveryCycle(nowMs);
      } catch {
        bump(state, 'discoveryErrors');
      }
      dueAt.discovery = nowMs;
      if (changed) persist(nowMs);
    }

    const reason = currentStopReason(nowMs);
    if (!once && (lastStatusAtMs === null || nowMs - lastStatusAtMs >= STATUS_WRITE_MS)) {
      syncAppendFailures();
      writeStatus(nowMs, 'RUNNING', reason);
      lastStatusAtMs = nowMs;
    }

    if (reason !== 'NONE' && openPositionCount(state) === 0) {
      if (!once) {
        try {
          persist(nowMs);
          const report = await summarize(config, { nowIso: isoFromMs(nowMs) });
          atomicWriteJson(config.paths.summaryFile, report);
        } catch (err) {
          bump(state, 'summaryFailures');
          sourceLogger.logFatal?.('summary failed', err);
        }
        writeStatus(nowMs, 'RUN COMPLETE', reason);
      }
      const renderedStatus = once ? statusText(nowMs, 'RUN COMPLETE', reason) : null;
      return { complete: true, reason, counts: tickCounts, renderedStatus };
    }

    const renderedStatus = once ? statusText(nowMs, 'RUNNING', reason) : null;
    return { complete: false, reason, counts: tickCounts, renderedStatus };
  }

  // Run one tick, serializing overlapping calls
  function runTick() {
    if (tickPromise !== null) return tickPromise;
    tickPromise = doTick().finally(() => {
      tickPromise = null;
    });
    return tickPromise;
  }

  // Stop scheduling, wait for the in-flight tick, then save state and outbox
  async function shutdown() {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      stopped = true;
      if (tickPromise !== null) {
        try {
          await tickPromise;
        } catch {
          // A failed tick never blocks shutdown
        }
      }
      if (!once) {
        syncAppendFailures();
        persist(nowFn());
        writeOutbox();
      }
    })();
    return shutdownPromise;
  }

  recordEquity(state, equityPoint(state), isoFromMs(nowFn()));
  writeOutbox();

  return { runTick, shutdown, getState: () => state };
}

// Run one scanner tick; exported for callers and tests
export async function runCycle(scanner) {
  return scanner.runTick();
}

// Parse flags, wire real dependencies, and run the loop or a one-shot mode
export async function main() {
  let flags = null;
  try {
    flags = parseFlags(process.argv);
  } catch {
    console.error(usageText());
    process.exitCode = 1;
    return;
  }

  if (flags.selftest) {
    const result = runSelftest();
    printSelftest(result);
    process.exitCode = (result?.failed ?? 0) > 0 ? 1 : 0;
    return;
  }

  if (flags.dryConfig) {
    await dryConfigMain();
    return;
  }

  const selftest = runSelftest();
  if ((selftest?.failed ?? 0) > 0) {
    printSelftest(selftest);
    console.error('self-test failed; refusing to start');
    process.exitCode = 1;
    return;
  }

  const loaded = loadConfig(CONFIG_PATH);
  const config = loaded.config;
  const configHash = loaded.configHash;
  const logger = flags.once ? createConsoleLogger() : createLogger(config, configHash);
  const http = createHttp(config, { nowFn: Date.now, sleepFn: sleep });
  const scanner = await createScanner({
    config,
    configHash,
    http,
    logger,
    nowFn: Date.now,
    sleepFn: sleep,
    statePath: config.paths.stateFile,
    acceptConfigChange: flags.acceptConfigChange,
    once: flags.once,
    print: (line) => console.log(line),
  });

  if (flags.once) {
    const result = await scanner.runTick();
    const counts = isObject(result?.counts) ? result.counts : emptyCounts();
    console.log(`observations: ${counts.observations}`);
    console.log(`tracked: ${counts.tracked}`);
    console.log(`dropped: ${counts.dropped}`);
    console.log(`apiCalls: ${counts.apiCalls}`);
    console.log(`apiFailures: ${counts.apiFailures}`);
    if (isNonEmptyString(result?.renderedStatus)) console.log(result.renderedStatus);
    await scanner.shutdown();
    return;
  }

  let shuttingDown = false;
  let timer = null;

  // Stop the scheduler and exit cleanly, with a forced exit after the grace period
  const stop = async (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer !== null) clearTimeout(timer);
    const force = setTimeout(() => process.exit(code), FORCE_EXIT_MS);
    try {
      await scanner.shutdown();
    } catch {
      // Shutdown must still exit even if the final save fails
    }
    clearTimeout(force);
    process.exit(code);
  };

  process.on('SIGINT', () => {
    stop(0);
  });
  process.on('SIGTERM', () => {
    stop(0);
  });

  // Run one tick, then schedule the next base tick without overlap
  const tick = async () => {
    if (shuttingDown) return;
    let result = null;
    try {
      result = await scanner.runTick();
    } catch (err) {
      logger.logFatal('tick failed', err);
    }
    if (result?.complete === true) {
      await stop(0);
      return;
    }
    timer = setTimeout(tick, BASE_TICK_MS);
  };
  timer = setTimeout(tick, 0);
}

const invokedDirectly =
  Array.isArray(process.argv) &&
  isNonEmptyString(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[PAPER-SCANNER] ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
