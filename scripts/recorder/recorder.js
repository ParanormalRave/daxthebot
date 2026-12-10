// R4 recorder: a separate service that records every new token, follows the ones with
// real liquidity for up to 48 hours, and stores snapshots in SQLite (SPEC R4).
// Reuses the paper scanner's discovery.js and http.js read-only, with its OWN http client
// and rate limiter. It never writes to data/paper-scanner and never touches the frozen config.
//
// Usage (run from the project folder):
//   node scripts/recorder/recorder.js            run forever
//   node scripts/recorder/recorder.js --once     one discovery + one round of checks, then exit
//   node scripts/recorder/recorder.js --status   print counts and the last write time, then exit
import { socialsFromPair } from './socials.js';
import { createHttp } from "../paper-scanner/http.js";
import { runDiscovery } from "../paper-scanner/discovery.js";
import { openDb, inTransaction, setMeta, getMeta, DB_PATH } from "./schema.js";
import fs from "node:fs";

// ---- settings ---------------------------------------------------------------------------
const HOUR_MS = 3600_000;
const FOLLOW_MS = 48 * HOUR_MS; // follow a token for up to 48 hours
const DISCOVERY_EVERY_MS = 60_000; // look for new tokens once a minute
const TICK_MS = 15_000; // check which followed tokens are due every 15 s
const FLUSH_EVERY_MS = 30_000; // write buffered rows to SQLite in batches
const FLUSH_AT_ROWS = 2000;
const STATUS_LOG_EVERY_MS = 5 * 60_000; // one status line in the log every 5 minutes
const MAX_WATCHING = 60_000; // hard cap on followed tokens (memory/API safety)
const MAX_REQUESTS_PER_TICK = 45; // DexScreener batch requests per tick (30 mints each)
const BATCH = 30;

// How often a followed token is checked, by its age since first seen
function intervalForAge(ageMs) {
  if (ageMs < 30 * 60_000) return 60_000; // first 30 min: every minute
  if (ageMs < 3 * HOUR_MS) return 120_000; // up to 3 h: every 2 minutes
  if (ageMs < 12 * HOUR_MS) return 600_000; // up to 12 h: every 10 minutes
  return 1_800_000; // up to 48 h: every 30 minutes
}

// When to stop following: these tokens are dead and further checks only cost requests
const DEAD_MISSES = 5; // DexScreener has no pair 5 checks in a row
const DEAD_LOW_LIQ_USD = 300; // liquidity under $300 ...
const DEAD_LOW_LIQ_CHECKS = 3; // ... 3 checks in a row
const DEAD_PRICE_FRACTION = 0.05; // price at or below 5% of the first price ...
const DEAD_PRICE_CHECKS = 3; // ... 3 checks in a row

// Recorder's own HTTP config: same public endpoints as the scanner, lower budgets so the two
// processes together stay well inside each API's per-IP limits.
const CONFIG = {
  discovery: {
    geckoTerminalNewPools: {
      enabled: true,
      url: "https://api.geckoterminal.com/api/v2/networks/solana/new_pools",
      pages: 3,
    },
    dexScreenerProfiles: {
      enabled: true,
      url: "https://api.dexscreener.com/token-profiles/latest/v1",
    },
    dexScreenerPairsBatchUrl: "https://api.dexscreener.com/tokens/v1/solana/",
    dexScreenerBatchSize: BATCH,
  },
  rateLimits: {
    geckoTerminalMaxReqPerMin: 8, // scanner uses 10; GeckoTerminal allows ~30/min per IP
    geckoTerminalDelayBetweenPagesMs: 2500,
    dexScreenerPairsMaxReqPerMin: 200, // scanner uses up to 250 budgeted, ~9 actual; DexScreener allows 300/min
  },
  polling: { httpTimeoutMs: 8000, backoffOn429Sec: 30 },
  watchlist: {
    minReserveUsdToTrack: 1500, // "real liquidity": same floor as the scanner
    launchpadDexIdsRecordOnly: [
      "pump-fun",
      "raydium-launchlab",
      "stonkfun",
      "bags-fm",
      "letsbonk-fun",
      "meteora-dbc",
    ],
  },
  entryFilter: { tradableDexIds: ["raydium", "pumpswap", "meteora"] },
};

// ---- small helpers ----------------------------------------------------------------------
const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const bool = (v) => (v === true ? 1 : v === false ? 0 : null);
const log = (...args) => console.log(new Date().toISOString(), ...args);

// Pick the most liquid pair whose base token is this mint
function bestPairFor(mint, pairs) {
  let best = null;
  for (const p of pairs) {
    if (p?.chainId !== "solana" || p?.baseToken?.address !== mint) continue;
    const liq = num(p?.liquidity?.usd) ?? -1;
    if (best === null || liq > (num(best?.liquidity?.usd) ?? -1)) best = p;
  }
  return best;
}

// ---- recorder ---------------------------------------------------------------------------
export function createRecorder({ db, http, nowFn = Date.now } = {}) {
  const watching = new Map(); // mint -> { firstSeenMs, nextCheckMs, entryPrice, misses, lowLiq, lowPrice }
  const snapBuffer = [];
  const tokenStatusBuffer = [];
  const discoveryState = { dedupe: { mints: {}, pools: {} }, counters: {} };
  const stats = {
    discoveryRuns: 0,
    discoveryFailed: 0,
    newTokens: 0,
    tracked: 0,
    snapshots: 0,
    requests: 0,
    failures: 0,
    http429: 0,
    died: 0,
    done: 0,
  };
  let lastFlushMs = nowFn();

  const insertToken = db.prepare(`INSERT OR IGNORE INTO tokens (
      mint, first_seen_ms, discovery_source, also_seen_in, pool_address, dex_id, gecko_dex_id, pool_created_ms,
      reserve_usd, fdv_usd, has_website, has_twitter, has_social, is_cto, ends_with_pump,
      sol_price_usd, sol_change_1h, sol_change_24h, utc_hour, feed_gap, tracked, drop_reason, status, updated_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertSnap = db.prepare(`INSERT INTO snapshots (
      mint, ts_ms, age_min, found, pair_address, dex_id, price_usd, price_native, liquidity_usd, fdv, market_cap,
      vol_m5, vol_h1, vol_h24, chg_m5, chg_h1, chg_h6, chg_h24, m5_no_trades, buys_m5, sells_m5, buys_h1, sells_h1)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const setEntry = db.prepare(
    "UPDATE tokens SET entry_price_usd = ?, entry_ms = ?, updated_ms = ? WHERE mint = ? AND entry_price_usd IS NULL",
  );
  const setStatus = db.prepare(
    "UPDATE tokens SET status = ?, status_reason = ?, updated_ms = ? WHERE mint = ?",
  );
  // Socials from DexScreener's pair info: only fills tokens whose socials are still unknown
  const setSocials = db.prepare(
    "UPDATE tokens SET has_website = ?, has_twitter = ?, has_social = ?, updated_ms = ? WHERE mint = ? AND has_social IS NULL",
  );

  // Resume after a restart: followed tokens and the 48 h dedupe window come back from SQLite
  function loadState() {
    const now = nowFn();
    for (const row of db
      .prepare(
        "SELECT mint, first_seen_ms, entry_price_usd FROM tokens WHERE status = 'watching'",
      )
      .all()) {
      watching.set(row.mint, {
        firstSeenMs: row.first_seen_ms,
        nextCheckMs: now,
        entryPrice: row.entry_price_usd,
        misses: 0,
        lowLiq: 0,
        lowPrice: 0,
      });
    }
    for (const row of db
      .prepare(
        "SELECT mint, first_seen_ms, pool_address FROM tokens WHERE first_seen_ms > ?",
      )
      .all(now - FOLLOW_MS)) {
      discoveryState.dedupe.mints[row.mint] = row.first_seen_ms;
      if (row.pool_address)
        discoveryState.dedupe.pools[row.pool_address] = row.first_seen_ms;
    }
    const last = num(getMeta(db, "lastDiscoveryNewestPoolAtMs"));
    if (last !== null) discoveryState.lastDiscoveryNewestPoolAtMs = last;
    return watching.size;
  }

  // Forget dedupe entries older than 48 h so memory stays bounded
  function pruneDedupe() {
    const cutoff = nowFn() - FOLLOW_MS;
    for (const type of ["mints", "pools"]) {
      const map = discoveryState.dedupe[type];
      for (const key of Object.keys(map))
        if (map[key] < cutoff) delete map[key];
    }
  }

  // One discovery cycle: record every new token, start following the tracked ones
  async function discover() {
    const result = await runDiscovery(discoveryState, CONFIG, http, {});
    const now = nowFn();
    stats.discoveryRuns += 1;
    if (result.pagesFetched === 0) {
      stats.discoveryFailed += 1;
      log(
        "warning: discovery fetched 0 GeckoTerminal pages (API down, blocked or rate limited)",
      );
    }
    inTransaction(db, () => {
      for (const o of result.observations) {
        const follow = o.tracked === true && watching.size < MAX_WATCHING;
        const status = follow ? "watching" : "untracked";
        const reason = o.tracked === true && !follow ? "watch_cap" : o.reason;
        insertToken.run(
          o.mint,
          o.observedAtMs ?? now,
          o.discoverySource,
          JSON.stringify(o.alsoSeenIn ?? []),
          o.poolAddress,
          o.dexId,
          o.geckoDexId,
          o.poolCreatedAtMs,
          num(o.reserveUsd),
          num(o.fdvUsd),
          bool(o.hasWebsite),
          bool(o.hasTwitter),
          bool(o.hasSocialLinks),
          bool(o.isCtoFlag),
          bool(o.addressEndsWithPump),
          num(o.solPriceUsd),
          num(o.solChange1hPct),
          num(o.solChange24hPct),
          o.utcHour,
          o.feedGapSuspected === null || o.feedGapSuspected === undefined
            ? null
            : bool(o.feedGapSuspected),
          o.tracked ? 1 : 0,
          reason ?? null,
          status,
          now,
        );
        stats.newTokens += 1;
        if (follow) {
          stats.tracked += 1;
          watching.set(o.mint, {
            firstSeenMs: now,
            nextCheckMs: now,
            entryPrice: null,
            misses: 0,
            lowLiq: 0,
            lowPrice: 0,
          });
        }
      }
      if (discoveryState.lastDiscoveryNewestPoolAtMs)
        setMeta(
          db,
          "lastDiscoveryNewestPoolAtMs",
          discoveryState.lastDiscoveryNewestPoolAtMs,
        );
    });
    return result.observations.length;
  }

  function stopFollowing(mint, status, reason, now) {
    watching.delete(mint);
    tokenStatusBuffer.push([status, reason, now, mint]);
    if (status === "dead") stats.died += 1;
    if (status === "done") stats.done += 1;
  }

  // Record one DexScreener reading for a followed mint and update its schedule
  function recordReading(mint, w, pair, now) {
    const age = now - w.firstSeenMs;
    if (!pair) {
      snapBuffer.push([
        mint,
        now,
        age / 60000,
        0,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
      w.misses += 1;
    } else {
      const price = num(pair.priceUsd);
      const liq = num(pair.liquidity?.usd);
      const m5 = num(pair.priceChange?.m5);
      snapBuffer.push([
        mint,
        now,
        age / 60000,
        1,
        pair.pairAddress ?? null,
        pair.dexId ?? null,
        price,
        num(pair.priceNative),
        liq,
        num(pair.fdv),
        num(pair.marketCap),
        num(pair.volume?.m5),
        num(pair.volume?.h1),
        num(pair.volume?.h24),
        m5,
        num(pair.priceChange?.h1),
        num(pair.priceChange?.h6),
        num(pair.priceChange?.h24),
        m5 === null ? 1 : 0,
        num(pair.txns?.m5?.buys),
        num(pair.txns?.m5?.sells),
        num(pair.txns?.h1?.buys),
        num(pair.txns?.h1?.sells),
      ]);
      w.misses = 0;
      if (!w.socialsDone) {
        const soc = socialsFromPair(pair);
        if (soc) {
          tokenStatusBuffer.push(["__socials__", soc, now, mint]);
          w.socialsDone = true;
        }
      }
      if (price !== null && price > 0 && w.entryPrice === null) {
        w.entryPrice = price;
        tokenStatusBuffer.push(["__entry__", price, now, mint]);
      }
      w.lowLiq = liq !== null && liq < DEAD_LOW_LIQ_USD ? w.lowLiq + 1 : 0;
      w.lowPrice =
        w.entryPrice &&
        price !== null &&
        price <= w.entryPrice * DEAD_PRICE_FRACTION
          ? w.lowPrice + 1
          : 0;
    }
    stats.snapshots += 1;

    if (age >= FOLLOW_MS)
      return stopFollowing(mint, "done", "followed_48h", now);
    if (w.misses >= DEAD_MISSES)
      return stopFollowing(mint, "dead", "no_pair", now);
    if (w.lowLiq >= DEAD_LOW_LIQ_CHECKS)
      return stopFollowing(mint, "dead", "low_liquidity", now);
    if (w.lowPrice >= DEAD_PRICE_CHECKS)
      return stopFollowing(mint, "dead", "price_collapse", now);
    w.nextCheckMs = now + intervalForAge(age);
  }

  // Check every followed token that is due, in batches of 30 mints per request
  async function checkDue() {
    const now = nowFn();
    const due = [];
    for (const [mint, w] of watching)
      if (w.nextCheckMs <= now) due.push([mint, w]);
    due.sort((a, b) => a[1].nextCheckMs - b[1].nextCheckMs); // most overdue first
    const limit = Math.min(due.length, MAX_REQUESTS_PER_TICK * BATCH);
    let checked = 0;
    for (let i = 0; i < limit; i += BATCH) {
      const chunk = due.slice(i, i + BATCH);
      stats.requests += 1;
      let res;
      try {
        res = await http.dexTokens(chunk.map(([m]) => m));
      } catch (err) {
        stats.failures += 1;
        log("dexTokens threw:", err?.message);
        continue;
      }
      if (!res?.ok) {
        stats.failures += 1;
        if (res?.status === 429 || res?.error === "HTTP_429")
          stats.http429 += 1;
        continue; // leave these due; they are retried next tick
      }
      const pairs = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.pairs)
          ? res.data.pairs
          : [];
      const readAt = nowFn();
      for (const [mint, w] of chunk) {
        if (!watching.has(mint)) continue;
        recordReading(mint, w, bestPairFor(mint, pairs), readAt);
        checked += 1;
      }
      if (snapBuffer.length >= FLUSH_AT_ROWS) flush();
    }
    return checked;
  }

  // Write buffered snapshots and status changes in one transaction
  function flush() {
    const now = nowFn();
    if (snapBuffer.length === 0 && tokenStatusBuffer.length === 0) {
      setMeta(db, "heartbeatMs", now);
      lastFlushMs = now;
      return 0;
    }
    const rows = snapBuffer.splice(0);
    const changes = tokenStatusBuffer.splice(0);
    inTransaction(db, () => {
      for (const r of rows) insertSnap.run(...r);
      for (const [status, reason, at, mint] of changes) {
        if (status === "__entry__") setEntry.run(reason, at, at, mint);
        else if (status === "__socials__") setSocials.run(reason.hasWebsite, reason.hasTwitter, reason.hasSocial, at, mint);
        else setStatus.run(status, reason, at, mint);
      }
      setMeta(db, "heartbeatMs", now);
      setMeta(db, "lastWriteMs", now);
    });
    lastFlushMs = now;
    return rows.length;
  }

  function statusLine() {
    let dbMiB = null;
    try {
      dbMiB = (fs.statSync(DB_PATH).size / 1048576).toFixed(1);
    } catch {
      /* not created yet */
    }
    const line =
      `watching=${watching.size} discovery=${stats.discoveryRuns - stats.discoveryFailed}/${stats.discoveryRuns}ok new=${stats.newTokens} tracked=${stats.tracked} snapshots=${stats.snapshots} ` +
      `requests=${stats.requests} failures=${stats.failures} http429=${stats.http429} died=${stats.died} done=${stats.done} dbMiB=${dbMiB}`;
    for (const k of Object.keys(stats)) stats[k] = 0;
    return line;
  }

  return {
    loadState,
    discover,
    checkDue,
    flush,
    pruneDedupe,
    statusLine,
    get lastFlushMs() {
      return lastFlushMs;
    },
    get watchingCount() {
      return watching.size;
    },
  };
}

// ---- entry points -----------------------------------------------------------------------
function printStatus() {
  if (!fs.existsSync(DB_PATH)) {
    console.log("no database yet at", DB_PATH);
    return;
  }
  const db = openDb(DB_PATH, { readOnly: true });
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const now = Date.now();
  const tokens = one("SELECT COUNT(*) AS n FROM tokens").n;
  const byStatus = db
    .prepare("SELECT status, COUNT(*) AS n FROM tokens GROUP BY status")
    .all();
  const snaps = one("SELECT COUNT(*) AS n, MAX(ts_ms) AS last FROM snapshots");
  const lastHour = one(
    "SELECT COUNT(*) AS n FROM snapshots WHERE ts_ms > ?",
    now - HOUR_MS,
  ).n;
  const hb = num(getMeta(db, "heartbeatMs"));
  const started = num(getMeta(db, "startedMs"));
  console.log(
    `db: ${DB_PATH} (${(fs.statSync(DB_PATH).size / 1048576).toFixed(1)} MiB)`,
  );
  console.log(
    `tokens: ${tokens}  ${byStatus.map((r) => `${r.status}=${r.n}`).join("  ")}`,
  );
  console.log(`snapshots: ${snaps.n}  in last hour: ${lastHour}`);
  console.log(
    `last snapshot: ${snaps.last ? new Date(snaps.last).toISOString() : "none"}`,
  );
  console.log(
    `heartbeat: ${hb ? `${new Date(hb).toISOString()} (${Math.round((now - hb) / 1000)} s ago)` : "none"}`,
  );
  console.log(
    `running since: ${started ? `${new Date(started).toISOString()} (${((now - started) / HOUR_MS).toFixed(1)} h)` : "unknown"}`,
  );
  db.close();
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--status")) return printStatus();

  const db = openDb();
  const http = createHttp(CONFIG);
  const rec = createRecorder({ db, http });
  const resumed = rec.loadState();
  log(`recorder starting: resumed ${resumed} followed tokens, db ${DB_PATH}`);

  if (args.has("--once")) {
    const found = await rec.discover();
    const checked = await rec.checkDue();
    const written = rec.flush();
    log(
      `once: discovered ${found}, checked ${checked}, wrote ${written} snapshots`,
    );
    log(rec.statusLine());
    db.close();
    return;
  }

  setMeta(db, "startedMs", Date.now());
  let stopping = false;
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    log(`received ${sig}, flushing and stopping`);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  let nextDiscovery = 0;
  let nextStatus = Date.now() + STATUS_LOG_EVERY_MS;
  let nextPrune = Date.now() + HOUR_MS;

  while (!stopping) {
    const loopStart = Date.now();
    try {
      if (loopStart >= nextDiscovery) {
        nextDiscovery = loopStart + DISCOVERY_EVERY_MS;
        await rec.discover();
      }
      await rec.checkDue();
      if (Date.now() - rec.lastFlushMs >= FLUSH_EVERY_MS) rec.flush();
      if (Date.now() >= nextStatus) {
        nextStatus = Date.now() + STATUS_LOG_EVERY_MS;
        log(rec.statusLine());
      }
      if (Date.now() >= nextPrune) {
        nextPrune = Date.now() + HOUR_MS;
        rec.pruneDedupe();
      }
    } catch (err) {
      // One bad cycle never kills the service; systemd restarts it only if the process dies
      log("cycle error:", err?.stack || err?.message || err);
    }
    const wait = TICK_MS - (Date.now() - loopStart);
    if (wait > 0 && !stopping) await new Promise((r) => setTimeout(r, wait));
  }

  try {
    rec.flush();
  } catch (err) {
    log("final flush failed:", err?.message);
  }
  db.close();
  log("recorder stopped");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
