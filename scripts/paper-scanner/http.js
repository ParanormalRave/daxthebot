import { sleep as utilSleep, numOrNull, isNonEmptyString } from './util.js';

const USER_AGENT = 'dax-paper-scanner';
const MAX_ATTEMPTS = 3;
const WINDOW_MS = 60000;
const SOL_PRICE_CACHE_MS = 60000;
const RETRY_DELAY_MS = 2000;
const RETRY_AFTER_CAP_MS = 60000;
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

// Hosts allowed by SPEC and config.js validation
const DEFAULT_ALLOWED_HOSTS = [
  'api.geckoterminal.com',
  'api.dexscreener.com',
  'api.rugcheck.xyz',
];

// Return true when a value is a plain non-array object
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Read a numeric setting from the flat or nested polling config
function configNumber(config, key) {
  const direct = numOrNull(config?.[key]);
  if (direct !== null) return direct;
  return numOrNull(config?.polling?.[key]);
}

// Collect every configured request URL used by the scanner
function configuredUrls(config) {
  return [
    config?.discovery?.geckoTerminalNewPools?.url,
    config?.discovery?.dexScreenerProfiles?.url,
    config?.discovery?.dexScreenerPairsBatchUrl,
    config?.security?.rugCheckReportUrlTemplate,
  ].filter((url) => isNonEmptyString(url));
}

// Build the host allowlist from config URLs plus the SPEC API hosts
function buildAllowedHosts(config) {
  const hosts = new Set(DEFAULT_ALLOWED_HOSTS);
  for (const raw of configuredUrls(config)) {
    try {
      hosts.add(new URL(raw.replace('{mint}', 'mint')).hostname);
    } catch {
      // config.js validates URLs; a malformed one simply adds no host here
    }
  }
  return hosts;
}

// Parse and validate a URL, throwing a programmer error when it is not allowed
function assertAllowedUrl(rawUrl, allowedHosts) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('URL must be a non-empty string');
  }
  let parsed = null;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`https required for host ${parsed.hostname}`);
  }
  if (!allowedHosts.has(parsed.hostname)) {
    throw new Error(`host not allowed: ${parsed.hostname}`);
  }
  return parsed;
}

// Create a token-bucket limiter meant to be instantiated once per host
export function createLimiter(maxReqPerMin, minGapMs, deps = {}) {
  const sleepFn = typeof deps?.sleepFn === 'function' ? deps.sleepFn : utilSleep;
  const nowFn = typeof deps?.nowFn === 'function' ? deps.nowFn : Date.now;
  const rate = numOrNull(maxReqPerMin);
  const ratePerMs = rate !== null && rate > 0 ? rate / 60000 : null;
  const gapMs = Math.max(0, numOrNull(minGapMs) ?? 0);
  const capacity = ratePerMs === null ? 0 : Math.max(1, Math.floor(rate));
  let tokens = capacity;
  let lastRefillMs = nowFn();
  let lastStartMs = -Infinity;

  // Wait for one token and the minimum gap, then consume the token
  async function acquire() {
    for (;;) {
      const now = nowFn();
      if (ratePerMs !== null) {
        const elapsed = Math.max(0, now - lastRefillMs);
        tokens = Math.min(capacity, tokens + elapsed * ratePerMs);
        lastRefillMs = now;
      }
      const gapWait = Math.max(0, lastStartMs + gapMs - now);
      const tokenWait = ratePerMs !== null && tokens < 1 ? (1 - tokens) / ratePerMs : 0;
      const waitMs = Math.max(gapWait, tokenWait);
      if (waitMs <= 0) {
        if (ratePerMs !== null) tokens = Math.max(0, tokens - 1);
        lastStartMs = now;
        return;
      }
      await sleepFn(Math.max(1, Math.ceil(waitMs)));
    }
  }

  return { acquire, ratePerMs, gapMs };
}

// Read a header value from Headers, Map or a plain object, case-insensitively
function readHeader(headers, name) {
  if (headers === null || headers === undefined) return null;
  const lower = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const direct = headers.get(name);
    if (direct !== null && direct !== undefined) return String(direct);
    const lowered = headers.get(lower);
    return lowered === null || lowered === undefined ? null : String(lowered);
  }
  if (isObject(headers)) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== lower) continue;
      const value = headers[key];
      return value === null || value === undefined ? null : String(value);
    }
  }
  return null;
}

// Convert a Retry-After header (seconds or HTTP date) into milliseconds
function parseRetryAfter(headers, nowMs) {
  const raw = readHeader(headers, 'retry-after');
  if (raw === null || raw.trim().length === 0) return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

// Build an abort signal for the configured timeout when the runtime supports it
function makeTimeoutSignal(timeoutMs) {
  if (timeoutMs === null || timeoutMs <= 0) return undefined;
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return undefined;
  try {
    return AbortSignal.timeout(timeoutMs);
  } catch {
    return undefined;
  }
}

// Return true when a fetch failure looks like a timeout or abort
function isTimeoutError(err) {
  return err?.name === 'AbortError' || err?.name === 'TimeoutError';
}

// Read a JSON body from a fetch response
async function readJsonBody(response) {
  if (typeof response?.json === 'function') return response.json();
  if (typeof response?.text === 'function') {
    const text = await response.text();
    return text.trim().length === 0 ? null : JSON.parse(text);
  }
  throw new Error('response has no body reader');
}

// Pick the highest-liquidity Solana WSOL-base pair from a pairs list
function pickHighestLiquidityWsolPair(pairs) {
  let best = null;
  let bestLiquidity = null;
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!isObject(pair)) continue;
    if (pair.chainId !== 'solana') continue;
    if (pair.baseToken?.address !== WSOL_MINT) continue;
    const liquidity = numOrNull(pair.liquidity?.usd);
    if (liquidity === null) continue;
    if (bestLiquidity === null || liquidity > bestLiquidity) {
      best = pair;
      bestLiquidity = liquidity;
    }
  }
  return best;
}

// Read the most conservative request budget configured for a host
function hostBudget(config, host) {
  const rates = [];
  const gaps = [];
  if (host === 'api.geckoterminal.com') {
    rates.push(numOrNull(config?.rateLimits?.geckoTerminalMaxReqPerMin));
  } else if (host === 'api.dexscreener.com') {
    rates.push(numOrNull(config?.rateLimits?.dexScreenerPairsMaxReqPerMin));
  } else if (host === 'api.rugcheck.xyz') {
    rates.push(numOrNull(config?.rateLimits?.rugCheckMaxReqPerMin));
    gaps.push(numOrNull(config?.rateLimits?.rugCheckDelayBetweenCallsMs));
  }
  const usableRates = rates.filter((value) => value !== null && value > 0);
  const usableGaps = gaps.filter((value) => value !== null && value >= 0);
  return {
    maxReqPerMin: usableRates.length > 0 ? Math.min(...usableRates) : null,
    minGapMs: usableGaps.length > 0 ? Math.max(...usableGaps) : 0,
  };
}

// Build the HTTP client with injected fetch, sleep and clock
export function createHttp(config, deps = {}) {
  const fetchImpl = typeof deps?.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const sleepFn = typeof deps?.sleepFn === 'function' ? deps.sleepFn : utilSleep;
  const nowFn = typeof deps?.nowFn === 'function' ? deps.nowFn : Date.now;
  const allowedHosts = buildAllowedHosts(config);
  const limiters = new Map();
  const hostStats = new Map();

  // Return the per-host limiter, creating it on first use
  function getLimiter(host) {
    let limiter = limiters.get(host);
    if (!limiter) {
      const budget = hostBudget(config, host);
      limiter = createLimiter(budget.maxReqPerMin, budget.minGapMs, { sleepFn, nowFn });
      limiters.set(host, limiter);
    }
    return limiter;
  }

  // Count one request for the host inside a rolling one-minute window
  function recordRequest(host) {
    const now = nowFn();
    let entry = hostStats.get(host);
    if (!entry || now - entry.windowStartMs >= WINDOW_MS) {
      entry = { count: 0, windowStartMs: now };
      hostStats.set(host, entry);
    }
    entry.count += 1;
  }

  // Return rolling per-host request counts
  function getRequestStats() {
    const now = nowFn();
    const stats = {};
    for (const [host, entry] of hostStats.entries()) {
      stats[host] = now - entry.windowStartMs >= WINDOW_MS ? 0 : entry.count;
    }
    return stats;
  }

  // Perform one request with retries, never throwing on HTTP failures
  async function executeRequest(parsedUrl) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, status: null, data: null, error: 'NETWORK' };
    }
    const host = parsedUrl.hostname;
    const limiter = getLimiter(host);
    const timeoutMs = configNumber(config, 'httpTimeoutMs');
    const backoffMs = Math.max(0, (configNumber(config, 'backoffOn429Sec') ?? 0) * 1000);
    let lastStatus = null;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await limiter.acquire();
      recordRequest(host);

      let response = null;
      try {
        response = await fetchImpl(parsedUrl.toString(), {
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: makeTimeoutSignal(timeoutMs),
        });
      } catch (err) {
        lastStatus = null;
        lastError = isTimeoutError(err) ? 'TIMEOUT' : 'NETWORK';
        if (attempt < MAX_ATTEMPTS) await sleepFn(RETRY_DELAY_MS);
        continue;
      }

      const status = numOrNull(response?.status) ?? (response?.ok === true ? 200 : null);
      lastStatus = status;

      if (response?.ok === true) {
        try {
          const data = await readJsonBody(response);
          return { ok: true, status, data, error: null };
        } catch (err) {
          if (isTimeoutError(err)) {
            lastError = 'TIMEOUT';
            if (attempt < MAX_ATTEMPTS) await sleepFn(RETRY_DELAY_MS);
            continue;
          }
          return { ok: false, status, data: null, error: 'PARSE' };
        }
      }

      if (status === 429) {
        lastError = 'HTTP_429';
        if (attempt < MAX_ATTEMPTS) {
          const retryAfterMs = parseRetryAfter(response?.headers, nowFn());
          await sleepFn(retryAfterMs !== null ? Math.min(retryAfterMs, RETRY_AFTER_CAP_MS) : backoffMs);
        }
        continue;
      }

      if (status !== null && status >= 500 && status <= 599) {
        lastError = 'HTTP_5XX';
        if (attempt < MAX_ATTEMPTS) await sleepFn(RETRY_DELAY_MS);
        continue;
      }

      return {
        ok: false,
        status,
        data: null,
        error: status !== null && status >= 400 && status < 500 ? 'HTTP_4XX' : 'NETWORK',
      };
    }

    return { ok: false, status: lastStatus, data: null, error: lastError ?? 'NETWORK' };
  }

  // Validate the URL synchronously, then run the retrying request
  function requestJson(rawUrl) {
    const parsed = assertAllowedUrl(rawUrl, allowedHosts);
    return executeRequest(parsed);
  }

  // Build the request URL for one GeckoTerminal new-pools page
  function geckoNewPools(page) {
    const base = config?.discovery?.geckoTerminalNewPools?.url;
    if (!isNonEmptyString(base)) throw new Error('discovery.geckoTerminalNewPools.url is missing');
    const pageNumber = numOrNull(page);
    if (pageNumber === null || !Number.isInteger(pageNumber) || pageNumber < 1) {
      throw new Error('geckoNewPools page must be a positive integer');
    }
    const url = new URL(base);
    url.searchParams.set('page', String(pageNumber));
    return requestJson(url.toString());
  }

  // Request the latest DexScreener token profiles
  function dexProfiles() {
    const base = config?.discovery?.dexScreenerProfiles?.url;
    if (!isNonEmptyString(base)) throw new Error('discovery.dexScreenerProfiles.url is missing');
    return requestJson(base);
  }

  // Request DexScreener pairs for up to the configured batch of mints
  function dexTokens(mints) {
    if (!Array.isArray(mints)) throw new Error('dexTokens requires an array of mints');
    const configuredCap = numOrNull(config?.discovery?.dexScreenerBatchSize);
    const cap = configuredCap !== null && Number.isInteger(configuredCap) && configuredCap > 0 ? configuredCap : 30;
    if (mints.length > cap) throw new Error(`dexTokens accepts at most ${cap} mints`);
    const cleaned = mints.map((mint) => {
      if (!isNonEmptyString(mint)) throw new Error('dexTokens mints must be non-empty strings');
      return mint.trim();
    });
    const base = config?.discovery?.dexScreenerPairsBatchUrl;
    if (!isNonEmptyString(base)) throw new Error('discovery.dexScreenerPairsBatchUrl is missing');
    const separator = base.endsWith('/') ? '' : '/';
    return requestJson(`${base}${separator}${cleaned.join(',')}`);
  }

  // Request the RugCheck report for one mint address
  function rugCheckReport(mint) {
    if (!isNonEmptyString(mint)) throw new Error('rugCheckReport requires a mint address');
    const template = config?.security?.rugCheckReportUrlTemplate;
    if (!isNonEmptyString(template) || !template.includes('{mint}')) {
      throw new Error('security.rugCheckReportUrlTemplate must contain {mint}');
    }
    return requestJson(template.replace('{mint}', encodeURIComponent(mint.trim())));
  }

  let solPriceCache = null;

  // Return the SOL price and 1h/24h changes, caching every outcome for 60 s
  async function solPriceUsd() {
    const now = nowFn();
    if (solPriceCache !== null && now - solPriceCache.atMs < SOL_PRICE_CACHE_MS) {
      return { ...solPriceCache.value };
    }
    const fallback = numOrNull(config?.paper?.solPriceUsdFallback) ?? numOrNull(config?.solPriceUsdFallback);
    let value = { solPriceUsd: fallback, solChange1hPct: null, solChange24hPct: null };
    const base = config?.discovery?.dexScreenerPairsBatchUrl;
    if (isNonEmptyString(base)) {
      const separator = base.endsWith('/') ? '' : '/';
      const response = await requestJson(`${base}${separator}${WSOL_MINT}`);
      if (response.ok === true) {
        const payload = response.data;
        const pairs = Array.isArray(payload) ? payload : Array.isArray(payload?.pairs) ? payload.pairs : [];
        const best = pickHighestLiquidityWsolPair(pairs);
        const price = numOrNull(best?.priceUsd);
        if (price !== null && price > 0) {
          value = {
            solPriceUsd: price,
            solChange1hPct: numOrNull(best?.priceChange?.h1),
            solChange24hPct: numOrNull(best?.priceChange?.h24),
          };
        }
      }
    }
    solPriceCache = { atMs: now, value };
    return { ...value };
  }

  return {
    requestJson,
    createLimiter,
    getRequestStats,
    geckoNewPools,
    dexProfiles,
    dexTokens,
    rugCheckReport,
    solPriceUsd,
  };
}

export default createHttp;
