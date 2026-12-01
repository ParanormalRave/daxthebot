import { bump } from './state.js';
import { numOrNull, isNonEmptyString, round } from './util.js';

const INACTIVE_STATES = new Set(['closed', 'expired', 'dropped']);
const BATCH_LIMIT = 30;
const FIRST_60_MINUTES_MS = 60 * 60 * 1000;
const MS_PER_MINUTE = 60000;

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Return a trimmed non-empty string or null
function trimmedOrNull(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

// Return true when an entry still participates in polling
function isActive(entry) {
  return isObject(entry) && !INACTIVE_STATES.has(entry.state);
}

// Count active watchlist entries for the capacity limiter
function activeCount(state) {
  if (!isObject(state.watchlist)) return 0;
  return Object.values(state.watchlist).filter(isActive).length;
}

// Ensure the watchlist map exists without replacing existing entries
function ensureWatchlist(state) {
  if (!isObject(state.watchlist)) state.watchlist = {};
}

// Read a poll interval in seconds for the entry's current state
function pollIntervalSec(entry, config, nowMs) {
  const intervals = config.watchlist?.pollIntervalSecByState;
  const discoveredAtMs = numOrNull(entry.discoveredAtMs) ?? nowMs;
  if (entry.state === 'launchpad_watch') {
    return nowMs - discoveredAtMs < FIRST_60_MINUTES_MS
      ? numOrNull(intervals?.launchpadFirst60Min)
      : numOrNull(intervals?.launchpadAfter60Min);
  }
  if (entry.state === 'amm_candidate') return numOrNull(intervals?.ammCandidate);
  return null;
}

// Read the tradable dex ids from either config layout
function tradableDexIds(config) {
  const ids = config.entryFilter?.tradableDexIds ?? config.filters?.tradableDexIds;
  return Array.isArray(ids) ? ids.filter(isNonEmptyString).map((id) => id.trim()) : [];
}

// Return the watchlist entry for a mint, or throw a TypeError
function requireEntry(state, mint) {
  if (!isObject(state)) throw new TypeError('watchlist operation requires a state object');
  const key = trimmedOrNull(mint);
  if (key === null) throw new TypeError('watchlist operation requires a non-empty mint');
  const entry = isObject(state.watchlist) ? state.watchlist[key] : null;
  if (!isObject(entry)) throw new TypeError(`no watchlist entry for mint ${key}`);
  return entry;
}

// Return the highest-liquidity eligible pair, ignoring pairs without a creation time
export function pickTradablePair(pairs, config, state = null) {
  const allowed = new Set(tradableDexIds(config));
  if (allowed.size === 0) return null;
  let best = null;
  let bestLiquidity = null;
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!isObject(pair)) continue;
    if (pair.chainId !== 'solana') continue;
    const dexId = trimmedOrNull(pair.dexId);
    if (dexId === null || !allowed.has(dexId)) continue;
    if (numOrNull(pair.pairCreatedAt) === null) {
      if (state !== null) bump(state, 'pairsIgnoredNoCreatedAt');
      continue;
    }
    const liquidity = numOrNull(pair.liquidity?.usd);
    if (liquidity === null) {
      if (best === null) best = pair;
      continue;
    }
    if (bestLiquidity === null || liquidity > bestLiquidity) {
      best = pair;
      bestLiquidity = liquidity;
    }
  }
  return best;
}

// Create a launchpad_watch entry for a new mint unless the capacity limiter rejects it
export function addEntry(state, config, mint, source, nowMs, info = {}) {
  if (!isObject(state)) throw new TypeError('addEntry requires a state object');
  if (!isObject(config)) throw new TypeError('addEntry requires a config object');
  if (!isNonEmptyString(mint)) throw new TypeError('addEntry requires a non-empty mint');
  if (!Number.isFinite(nowMs)) throw new TypeError('addEntry requires a finite nowMs');
  ensureWatchlist(state);
  const key = mint.trim();
  if (Object.prototype.hasOwnProperty.call(state.watchlist, key)) {
    return state.watchlist[key];
  }
  const cap = numOrNull(config.watchlist?.maxTrackedConcurrently);
  if (cap !== null && activeCount(state) >= cap) {
    bump(state, 'droppedCapReached');
    return null;
  }
  const entry = {
    mint: key,
    discoveredAtMs: nowMs,
    firstSource: trimmedOrNull(source) ?? 'unknown',
    state: 'launchpad_watch',
    launchpadDexId: trimmedOrNull(info?.launchpadDexId),
    nextPollAtMs: nowMs,
    snapshotsLogged: [],
    recentPrices: [],
    firstPrice: null,
    maxPrice: null,
    minPrice: null,
    graduationAtMs: null,
    graduationDelayMinutes: null,
    ammPair: null,
    dropReason: null,
    inactiveAtMs: null,
    security: { status: 'none', attempts: 0, nextAttemptAtMs: 0, reasons: [] },
  };
  entry.nextPollAtMs = nextPollAtMs(entry, config, nowMs);
  state.watchlist[key] = entry;
  return entry;
}

// Compute the next poll time from the current state's cadence
export function nextPollAtMs(entry, config, nowMs) {
  const seconds = pollIntervalSec(entry, config, nowMs);
  if (seconds === null || seconds < 0) return nowMs;
  return nowMs + seconds * 1000;
}

// Update first/max/min price and the last two positive prices from one observed pair
function updatePriceStats(entry, pair) {
  const price = numOrNull(pair?.priceUsd);
  if (price === null || price <= 0) return;
  if (numOrNull(entry.firstPrice) === null) entry.firstPrice = price;
  const maxPrice = numOrNull(entry.maxPrice);
  const minPrice = numOrNull(entry.minPrice);
  if (maxPrice === null || price > maxPrice) entry.maxPrice = price;
  if (minPrice === null || price < minPrice) entry.minPrice = price;
  if (!Array.isArray(entry.recentPrices)) entry.recentPrices = [];
  entry.recentPrices.push(price);
  if (entry.recentPrices.length > 2) entry.recentPrices = entry.recentPrices.slice(-2);
}

// Return the first pair carrying a usable price, used only for tracking stats
function firstPricedPair(pairs) {
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!isObject(pair)) continue;
    const price = numOrNull(pair.priceUsd);
    if (price !== null && price > 0) return pair;
  }
  return null;
}

// Promote a launchpad_watch entry to amm_candidate when a tradable pair appears
export function promoteEntry(entry, pair, nowMs, config) {
  const discoveredAtMs = numOrNull(entry.discoveredAtMs) ?? nowMs;
  entry.state = 'amm_candidate';
  entry.graduationAtMs = nowMs;
  entry.graduationDelayMinutes =
    trimmedOrNull(entry.launchpadDexId) === null ? null : (nowMs - discoveredAtMs) / MS_PER_MINUTE;
  entry.ammPair = {
    pairAddress: trimmedOrNull(pair?.pairAddress),
    dexId: trimmedOrNull(pair?.dexId),
    pairCreatedAtMs: numOrNull(pair?.pairCreatedAt),
  };
  entry.nextPollAtMs = nextPollAtMs(entry, config, nowMs);
  return entry;
}

// Expire an entry when its state TTL has passed, counting the drop
export function expireEntry(entry, config, nowMs) {
  if (!isActive(entry)) return false;
  if (entry.state === 'launchpad_watch') {
    const ttlMinutes = numOrNull(config.watchlist?.launchpadTtlMinutes);
    const discoveredAtMs = numOrNull(entry.discoveredAtMs);
    if (ttlMinutes !== null && discoveredAtMs !== null && nowMs - discoveredAtMs > ttlMinutes * MS_PER_MINUTE) {
      entry.state = 'expired';
      entry.dropReason = 'droppedTtlExpired';
      entry.inactiveAtMs = nowMs;
      return true;
    }
    return false;
  }
  if (entry.state === 'amm_candidate') {
    const ttlMinutes = numOrNull(config.watchlist?.ammCandidateTtlMinutes);
    const pairCreatedAtMs = numOrNull(entry.ammPair?.pairCreatedAtMs);
    if (ttlMinutes !== null && pairCreatedAtMs !== null && nowMs - pairCreatedAtMs > ttlMinutes * MS_PER_MINUTE) {
      entry.state = 'expired';
      entry.dropReason = 'droppedTtlExpired';
      entry.inactiveAtMs = nowMs;
      return true;
    }
  }
  return false;
}

// Build one snapshot row for a due offset
function buildSnapshotRow(entry, pair, nowMs, offsetMinutes) {
  const price = numOrNull(pair?.priceUsd);
  const firstPrice = numOrNull(entry.firstPrice);
  const minPrice = numOrNull(entry.minPrice);
  const pairCreatedAtMs = numOrNull(pair?.pairCreatedAt);
  const discoveredAtMs = numOrNull(entry.discoveredAtMs) ?? nowMs;
  return {
    mint: entry.mint,
    priceUsd: price,
    liquidityUsd: numOrNull(pair?.liquidity?.usd),
    fdv: numOrNull(pair?.fdv),
    buys5m: numOrNull(pair?.txns?.m5?.buys),
    sells5m: numOrNull(pair?.txns?.m5?.sells),
    dexId: trimmedOrNull(pair?.dexId),
    pairAgeMinutes: pairCreatedAtMs === null ? null : (nowMs - pairCreatedAtMs) / MS_PER_MINUTE,
    offsetMinutes,
    lateByMinutes: (nowMs - discoveredAtMs) / MS_PER_MINUTE - offsetMinutes,
    forwardReturnFromDiscoveryPct:
      price === null || firstPrice === null || firstPrice <= 0
        ? null
        : round((price / firstPrice - 1) * 100, 4),
    maxDrawdownFromDiscoveryPct:
      minPrice === null || firstPrice === null || firstPrice <= 0
        ? null
        : round((minPrice / firstPrice - 1) * 100, 4),
    isMissing: pair === null,
  };
}

// Log every snapshot offset that is due and not yet recorded
export function buildSnapshots(entry, pair, nowMs, config) {
  const offsets = Array.isArray(config.watchlist?.snapshotOffsetsMinutes)
    ? config.watchlist.snapshotOffsetsMinutes.filter((value) => Number.isFinite(value))
    : [];
  if (!Array.isArray(entry.snapshotsLogged)) entry.snapshotsLogged = [];
  const discoveredAtMs = numOrNull(entry.discoveredAtMs) ?? nowMs;
  const ageMinutes = (nowMs - discoveredAtMs) / MS_PER_MINUTE;
  const rows = [];
  for (const offset of [...offsets].sort((a, b) => a - b)) {
    if (entry.snapshotsLogged.includes(offset)) continue;
    if (ageMinutes < offset) break;
    rows.push(buildSnapshotRow(entry, pair, nowMs, offset));
    entry.snapshotsLogged.push(offset);
  }
  return rows;
}

// Update price stats and log due snapshots for one existing entry
export function recordSnapshots(state, config, mint, pair, nowMs, logSnapshot) {
  if (!isObject(config)) throw new TypeError('recordSnapshots requires a config object');
  if (!Number.isFinite(nowMs)) throw new TypeError('recordSnapshots requires a finite nowMs');
  const entry = requireEntry(state, mint);
  const trackingPair = isObject(pair) ? pair : null;
  if (trackingPair !== null) updatePriceStats(entry, trackingPair);
  const rows = buildSnapshots(entry, trackingPair, nowMs, config);
  if (typeof logSnapshot === 'function') {
    for (const row of rows) {
      try {
        logSnapshot(row);
      } catch {
        // A logging failure must never stop the loop
      }
    }
  }
  return rows;
}

// Look up one mint's poll result from a Map or plain object
function lookupResult(pollResults, mint) {
  if (pollResults instanceof Map) return pollResults.get(mint);
  if (isObject(pollResults) && Object.prototype.hasOwnProperty.call(pollResults, mint)) {
    return pollResults[mint];
  }
  return undefined;
}

// Return watchlist entries due for a poll, sorted by nextPollAtMs
function dueEntries(state, config, nowMs, limit) {
  const watchlist = isObject(state?.watchlist) ? state.watchlist : {};
  const due = Object.values(watchlist)
    .filter(
      (entry) =>
        isActive(entry) &&
        entry.state !== 'in_position' &&
        (numOrNull(entry.nextPollAtMs) ?? 0) <= nowMs,
    )
    .sort((a, b) => (numOrNull(a.nextPollAtMs) ?? 0) - (numOrNull(b.nextPollAtMs) ?? 0));
  return limit === null ? due : due.slice(0, limit);
}

// Return the mints due for a poll, capped by limit
export function dueMints(state, config, nowMs, limit = BATCH_LIMIT) {
  if (!isObject(state)) throw new TypeError('dueMints requires a state object');
  if (!isObject(config)) throw new TypeError('dueMints requires a config object');
  if (!Number.isFinite(nowMs)) throw new TypeError('dueMints requires a finite nowMs');
  const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 0;
  return dueEntries(state, config, nowMs, cap).map((entry) => entry.mint);
}

// Group a DexScreener tokens response into per-mint poll results
export function groupPairsByMint(mints, response) {
  const requested = Array.isArray(mints) ? mints : [];
  const success = isObject(response) && response.ok === true && Array.isArray(response.data);
  const pairs = success ? response.data.filter(isObject) : [];
  const grouped = {};
  for (const mint of requested) {
    const key = trimmedOrNull(mint);
    if (key === null) continue;
    grouped[key] = success
      ? { pairs: pairs.filter((pair) => trimmedOrNull(pair.baseToken?.address) === key) }
      : { failed: true };
  }
  return grouped;
}

// Move an amm_candidate entry into in_position
export function markInPosition(state, mint, nowMs) {
  if (!Number.isFinite(nowMs)) throw new TypeError('markInPosition requires a finite nowMs');
  const entry = requireEntry(state, mint);
  if (entry.state !== 'amm_candidate') {
    throw new TypeError(`invalid transition ${entry.state} -> in_position`);
  }
  entry.state = 'in_position';
  return entry;
}

// Move an in_position entry into closed and stamp its inactivity time
export function markClosed(state, mint, nowMs) {
  if (!Number.isFinite(nowMs)) throw new TypeError('markClosed requires a finite nowMs');
  const entry = requireEntry(state, mint);
  if (entry.state !== 'in_position') {
    throw new TypeError(`invalid transition ${entry.state} -> closed`);
  }
  entry.state = 'closed';
  entry.inactiveAtMs = nowMs;
  return entry;
}

// Return and delete inactive entries whose keep window has passed
export function pruneInactive(state, nowMs, keepMs = 6 * 60 * 60 * 1000) {
  if (!isObject(state)) throw new TypeError('pruneInactive requires a state object');
  if (!Number.isFinite(nowMs)) throw new TypeError('pruneInactive requires a finite nowMs');
  if (!Number.isFinite(keepMs) || keepMs < 0) throw new TypeError('pruneInactive requires a non-negative keepMs');
  if (!isObject(state.watchlist)) return [];
  const rows = [];
  for (const [mint, entry] of Object.entries(state.watchlist)) {
    if (!isObject(entry) || !INACTIVE_STATES.has(entry.state)) continue;
    const anchor =
      numOrNull(entry.inactiveAtMs) ??
      numOrNull(entry.graduationAtMs) ??
      numOrNull(entry.discoveredAtMs) ??
      nowMs;
    if (nowMs - anchor < keepMs) continue;
    rows.push({
      event: 'entry_final',
      mint: entry.mint,
      firstSource: entry.firstSource,
      launchpadDexId: entry.launchpadDexId,
      state: entry.state,
      dropReason: entry.dropReason,
      discoveredAtMs: entry.discoveredAtMs,
      graduationAtMs: entry.graduationAtMs,
      graduationDelayMinutes: entry.graduationDelayMinutes,
      inactiveAtMs: entry.inactiveAtMs ?? null,
      firstPrice: entry.firstPrice,
      maxPrice: entry.maxPrice,
      minPrice: entry.minPrice,
    });
    delete state.watchlist[mint];
  }
  return rows;
}

// Poll due entries and return the amm_candidates with a chosen pair
export function updateWatchlist(state, config, nowMs, pollResults, deps = {}) {
  if (!isObject(state)) throw new TypeError('updateWatchlist requires a state object');
  if (!isObject(config)) throw new TypeError('updateWatchlist requires a config object');
  if (!Number.isFinite(nowMs)) throw new TypeError('updateWatchlist requires a finite nowMs');
  ensureWatchlist(state);
  const logSnapshot =
    typeof deps?.logSnapshot === 'function'
      ? deps.logSnapshot
      : typeof deps?.logger?.logSnapshot === 'function'
        ? deps.logger.logSnapshot
        : null;

  const due = dueEntries(state, config, nowMs, null);

  const candidates = [];
  for (const entry of due) {
    try {
      const result = lookupResult(pollResults, entry.mint);
      if (result === undefined) continue;
      if (isObject(result) && result.failed === true) {
        bump(state, 'lastError');
        continue;
      }
      const pairs = isObject(result) && Array.isArray(result.pairs) ? result.pairs : null;
      const missing = pairs === null;
      const chosen = missing ? null : pickTradablePair(pairs, config, state);

      if (entry.state === 'launchpad_watch' && chosen !== null) {
        promoteEntry(entry, chosen, nowMs, config);
      }

      const trackingPair = chosen !== null ? chosen : missing ? null : firstPricedPair(pairs);
      if (trackingPair !== null) updatePriceStats(entry, trackingPair);

      for (const row of buildSnapshots(entry, trackingPair, nowMs, config)) {
        if (logSnapshot !== null) {
          try {
            logSnapshot(row);
          } catch {
            // A logging failure must never stop the loop
          }
        }
      }

      if (expireEntry(entry, config, nowMs)) bump(state, 'droppedTtlExpired');
      entry.nextPollAtMs = nextPollAtMs(entry, config, nowMs);

      if (entry.state === 'amm_candidate' && chosen !== null) {
        candidates.push({ mint: entry.mint, pair: chosen });
      }
    } catch {
      bump(state, 'watchlistErrors');
    }
  }
  return candidates;
}
