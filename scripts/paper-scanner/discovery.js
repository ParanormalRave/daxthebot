import { bump } from './state.js';
import { sleep as utilSleep, numOrNull, isNonEmptyString } from './util.js';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FEED_GAP_TOLERANCE_MS = 5000;
const SOCIAL_LINK_TYPES = new Set(['twitter', 'telegram', 'discord']);

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Return a trimmed non-empty string or null
function trimmedOrNull(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

// Convert an ISO timestamp string to milliseconds or null
function isoToMs(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

// Normalize a dex id for comparison with DexScreener spellings (ids only, never addresses)
function classifyDexId(value) {
  const raw = trimmedOrNull(value);
  if (raw === null) return null;
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Strip the solana_ prefix from a GeckoTerminal base_token id
function mintFromGeckoId(value) {
  const raw = trimmedOrNull(value);
  if (raw === null) return null;
  return raw.startsWith('solana_') ? trimmedOrNull(raw.slice('solana_'.length)) : raw;
}

// Ensure the dedupe maps exist without replacing existing data
function ensureDedupe(state) {
  if (!isObject(state.dedupe)) state.dedupe = { mints: {}, pools: {} };
  if (!isObject(state.dedupe.mints)) state.dedupe.mints = {};
  if (!isObject(state.dedupe.pools)) state.dedupe.pools = {};
}

// Extract the row array from a successful HTTP response
function rowsOf(response) {
  if (!isObject(response) || response.ok !== true) return null;
  if (Array.isArray(response.data?.data)) return response.data.data;
  if (Array.isArray(response.data)) return response.data;
  return [];
}

// Normalize one GeckoTerminal new-pools row into a draft observation
function normalizeGeckoRow(row, page) {
  if (!isObject(row)) return null;
  const mint = mintFromGeckoId(row.relationships?.base_token?.data?.id);
  if (mint === null) return null;
  if (mint === WSOL_MINT || mint === USDC_MINT) return null;
  const poolAddress = trimmedOrNull(row.attributes?.address);
  if (poolAddress === null) return null;
  const geckoDexId = trimmedOrNull(row.relationships?.dex?.data?.id);
  const reserveUsd = numOrNull(row.attributes?.reserve_in_usd);
  const fdvGeckoUsd = numOrNull(row.attributes?.fdv_usd);
  return {
    mint,
    poolAddress,
    discoverySource: 'geckoterminal_new_pools',
    page,
    geckoDexId,
    dexId: classifyDexId(geckoDexId),
    poolCreatedAtMs: isoToMs(row.attributes?.pool_created_at),
    reserveUsd,
    reserveKnown: true,
    fdvUsd: fdvGeckoUsd,
    fdvGeckoUsd,
    hasWebsite: null,
    hasTwitter: null,
    hasSocialLinks: null,
    isCtoFlag: null,
    addressEndsWithPump: mint.endsWith('pump'),
  };
}

// Normalize one DexScreener token-profile row into a draft observation
function normalizeProfileRow(row) {
  if (!isObject(row)) return null;
  if (row.chainId !== 'solana') return null;
  const mint = trimmedOrNull(row.tokenAddress);
  if (mint === null) return null;
  if (mint === WSOL_MINT || mint === USDC_MINT) return null;
  const links = Array.isArray(row.links) ? row.links.filter(isObject) : [];
  const linkTypes = new Set(
    links.map((link) => (typeof link.type === 'string' ? link.type.trim().toLowerCase() : '')),
  );
  const hasTwitter = linkTypes.has('twitter');
  return {
    mint,
    poolAddress: trimmedOrNull(row.pairAddress),
    discoverySource: 'dexscreener_profiles',
    page: null,
    geckoDexId: null,
    dexId: null,
    poolCreatedAtMs: null,
    reserveUsd: null,
    reserveKnown: false,
    fdvUsd: numOrNull(row.fdv),
    fdvGeckoUsd: null,
    hasWebsite: linkTypes.has('website'),
    hasTwitter,
    hasSocialLinks: hasTwitter || [...SOCIAL_LINK_TYPES].some((type) => linkTypes.has(type)),
    isCtoFlag: row.cto === true,
    addressEndsWithPump: mint.endsWith('pump'),
  };
}

// Apply the reserve floor and record whether the draft is tracked
function applyReserveRule(draft, minReserveUsd) {
  if (!draft.reserveKnown || draft.reserveUsd === null) {
    draft.tracked = true;
    draft.reason = null;
    return;
  }
  if (minReserveUsd !== null && draft.reserveUsd < minReserveUsd) {
    draft.tracked = false;
    draft.reason = 'below_min_reserve';
    return;
  }
  draft.tracked = true;
  draft.reason = null;
}

// Keep the first draft per mint, merge duplicate sources and skip mints already deduped
function mergeByMint(drafts, knownMints) {
  const byMint = new Map();
  for (const draft of drafts) {
    if (Object.prototype.hasOwnProperty.call(knownMints, draft.mint)) continue;
    const existing = byMint.get(draft.mint);
    if (existing) {
      if (!existing.alsoSeenIn.includes(draft.discoverySource)) {
        existing.alsoSeenIn.push(draft.discoverySource);
      }
      continue;
    }
    draft.alsoSeenIn = [];
    byMint.set(draft.mint, draft);
  }
  return [...byMint.values()];
}

// Return the newest pool creation time among drafts, or null
function newestPoolTime(drafts) {
  let newest = null;
  for (const draft of drafts) {
    if (draft.poolCreatedAtMs === null) continue;
    if (newest === null || draft.poolCreatedAtMs > newest) newest = draft.poolCreatedAtMs;
  }
  return newest;
}

// Return the oldest pool creation time among drafts, or null
function oldestPoolTime(drafts) {
  let oldest = null;
  for (const draft of drafts) {
    if (draft.poolCreatedAtMs === null) continue;
    if (oldest === null || draft.poolCreatedAtMs < oldest) oldest = draft.poolCreatedAtMs;
  }
  return oldest;
}

// Detect a suspected feed gap: true, false, or null when it cannot be evaluated
function detectFeedGap(allDrafts, lastPageDrafts, state) {
  const previousNewest = numOrNull(state.lastDiscoveryNewestPoolAtMs);
  const newestThisPoll = newestPoolTime(allDrafts);
  if (newestThisPoll !== null) {
    state.lastDiscoveryNewestPoolAtMs = newestThisPoll;
  }
  if (previousNewest === null) return null;
  if (lastPageDrafts === null) return null;
  const oldestOnLastPage = oldestPoolTime(lastPageDrafts);
  if (oldestOnLastPage === null) return null;
  return oldestOnLastPage > previousNewest - FEED_GAP_TOLERANCE_MS;
}

// Build the known dex id set from the config lists (D1)
function knownDexIds(config) {
  const ids = new Set();
  const lists = [config.entryFilter?.tradableDexIds, config.watchlist?.launchpadDexIdsRecordOnly];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      const id = classifyDexId(value);
      if (id !== null) ids.add(id);
    }
  }
  return ids;
}

// Record an unknown Gecko dex id in the state counter map
function recordUnknownDexId(state, dexId, knownIds) {
  if (dexId === null || knownIds.has(dexId)) return;
  if (!isObject(state.unknownDexIdsSeen)) state.unknownDexIdsSeen = {};
  state.unknownDexIdsSeen[dexId] = (numOrNull(state.unknownDexIdsSeen[dexId]) ?? 0) + 1;
}

// Build the observation row logged for one new mint
function buildObservationRow(draft, options) {
  return {
    mint: draft.mint,
    discoverySource: draft.discoverySource,
    page: draft.page,
    poolAddress: draft.poolAddress,
    dexId: draft.dexId,
    geckoDexId: draft.geckoDexId,
    poolCreatedAtMs: draft.poolCreatedAtMs,
    reserveUsd: draft.reserveUsd,
    reserveKnown: draft.reserveKnown,
    minReserveUsdToTrack: options.minReserveUsd,
    fdvUsd: draft.fdvUsd,
    fdvGeckoUsd: draft.discoverySource === 'geckoterminal_new_pools' ? draft.fdvGeckoUsd : null,
    hasWebsite: draft.hasWebsite,
    hasTwitter: draft.hasTwitter,
    hasSocialLinks: draft.hasSocialLinks,
    isCtoFlag: draft.isCtoFlag,
    addressEndsWithPump: draft.addressEndsWithPump,
    tracked: draft.tracked,
    reason: draft.reason,
    alsoSeenIn: draft.alsoSeenIn,
    feedGapSuspected: options.feedGapSuspected,
    solPriceUsd: options.market.solPriceUsd,
    solChange1hPct: options.market.solChange1hPct,
    solChange24hPct: options.market.solChange24hPct,
    utcHour: options.market.utcHour,
    observedAtMs: options.nowMs,
  };
}

// Fetch and normalize one discovery cycle without opening positions or calling RugCheck
export async function runDiscovery(state, config, http, deps = {}) {
  if (!isObject(state)) throw new TypeError('runDiscovery requires a state object');
  if (!isObject(config)) throw new TypeError('runDiscovery requires a config object');
  if (!isObject(http)) throw new TypeError('runDiscovery requires an http client');

  const nowFn = typeof deps?.nowFn === 'function' ? deps.nowFn : Date.now;
  const sleepFn = typeof deps?.sleepFn === 'function' ? deps.sleepFn : utilSleep;
  const logObservation =
    typeof deps?.logObservation === 'function'
      ? deps.logObservation
      : typeof deps?.logger?.logObservation === 'function'
        ? deps.logger.logObservation
        : null;

  const nowMs = nowFn();
  ensureDedupe(state);

  const minReserveUsd = numOrNull(config.watchlist?.minReserveUsdToTrack);
  const geckoConfig = config.discovery?.geckoTerminalNewPools;
  const pagesRaw = numOrNull(geckoConfig?.pages);
  const pages = pagesRaw !== null && Number.isInteger(pagesRaw) && pagesRaw > 0 ? pagesRaw : 1;
  const geckoEnabled = geckoConfig?.enabled !== false && typeof http.geckoNewPools === 'function';
  const pageDelayMs = Math.max(0, numOrNull(config.rateLimits?.geckoTerminalDelayBetweenPagesMs) ?? 0);

  const market = {
    solPriceUsd: null,
    solChange1hPct: null,
    solChange24hPct: null,
    utcHour: new Date(nowMs).getUTCHours(),
  };
  if (typeof http.solPriceUsd === 'function') {
    try {
      const price = await http.solPriceUsd();
      market.solPriceUsd = numOrNull(price?.solPriceUsd);
      market.solChange1hPct = numOrNull(price?.solChange1hPct);
      market.solChange24hPct = numOrNull(price?.solChange24hPct);
    } catch {
      // Market context is descriptive only; a failure never blocks discovery
    }
  }

  const drafts = [];
  const draftsByPage = new Map();
  const knownIds = knownDexIds(config);
  let pagesFetched = 0;
  let lastPageFetched = null;

  if (geckoEnabled) {
    for (let page = 1; page <= pages; page += 1) {
      if (page > 1 && pageDelayMs > 0) await sleepFn(pageDelayMs);
      let response = null;
      try {
        response = await http.geckoNewPools(page);
      } catch {
        continue;
      }
      const rows = rowsOf(response);
      if (rows === null) continue;
      pagesFetched += 1;
      lastPageFetched = page;
      if (rows.length === 0) bump(state, 'discoveryEmptyPages');
      const pageDrafts = [];
      for (const row of rows) {
        try {
          const draft = normalizeGeckoRow(row, page);
          if (draft === null) continue;
          recordUnknownDexId(state, draft.dexId, knownIds);
          pageDrafts.push(draft);
          drafts.push(draft);
        } catch {
          // One bad row never kills the loop
        }
      }
      draftsByPage.set(page, pageDrafts);
    }
  }

  if (config.discovery?.dexScreenerProfiles?.enabled !== false && typeof http.dexProfiles === 'function') {
    let response = null;
    try {
      response = await http.dexProfiles();
    } catch {
      response = null;
    }
    const rows = rowsOf(response);
    if (rows !== null) {
      for (const row of rows) {
        try {
          const draft = normalizeProfileRow(row);
          if (draft === null) continue;
          drafts.push(draft);
        } catch {
          // One bad row never kills the loop
        }
      }
    }
  }

  const lastPageDrafts =
    lastPageFetched === null ? null : draftsByPage.get(lastPageFetched) ?? [];
  const feedGapSuspected = detectFeedGap(drafts, lastPageDrafts, state);

  const merged = mergeByMint(drafts, state.dedupe.mints);
  const observations = [];

  for (const draft of merged) {
    applyReserveRule(draft, minReserveUsd);
    if (!draft.tracked) bump(state, 'poolsDroppedBelowMinReserve');
    state.dedupe.mints[draft.mint] = nowMs;
    if (draft.poolAddress !== null) state.dedupe.pools[draft.poolAddress] = nowMs;
    const row = buildObservationRow(draft, {
      minReserveUsd,
      feedGapSuspected,
      market,
      nowMs,
    });
    observations.push(row);
    if (logObservation !== null) {
      try {
        logObservation(row);
      } catch {
        // A logging failure must never stop discovery
      }
    }
  }

  if (feedGapSuspected === true) bump(state, 'feedGapSuspected');

  return {
    observations,
    trackedMints: observations.filter((row) => row.tracked === true).map((row) => row.mint),
    pagesFetched,
    feedGapSuspected,
  };
}
