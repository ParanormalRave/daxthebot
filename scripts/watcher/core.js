// Paper position watcher: pure logic (no network), so it can be unit-tested.
//
// For every coin the paper scanner holds, the watcher follows a few on-chain token accounts
// over a Helius WebSocket and notes the first warning sign:
//   LIQ_DROP      the pool's SOL side fell by liqDropPct from its peak (liquidity being pulled)
//   CREATOR_SELL  the creator's token balance fell by creatorSellPct from its peak
//   HOLDER_DUMP   a top holder's balance fell by holderDumpPct from its peak
// It never trades. It only logs when it would have sold, so we can compare that with when the
// scanner actually sold. It cannot beat a one-transaction liquidity pull: it only sees it after.

export const WSOL = 'So11111111111111111111111111111111111111112';

export const DEFAULTS = Object.freeze({
  liqDropPct: Number(process.env.WATCH_LIQ_DROP_PCT || 50),
  creatorSellPct: Number(process.env.WATCH_CREATOR_SELL_PCT || 20),
  holderDumpPct: Number(process.env.WATCH_HOLDER_DUMP_PCT || 50),
  maxHolders: Number(process.env.WATCH_MAX_HOLDERS || 5),
  minHolderPct: Number(process.env.WATCH_MIN_HOLDER_PCT || 2),
});

// Open positions from the scanner's paper_trades.jsonl lines: entries with no final exit yet
export function openPositions(lines) {
  const open = new Map();
  const closed = new Map();
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.event === 'entry') {
      open.set(e.positionId, {
        positionId: e.positionId, mint: e.mint, pairAddress: e.pairAddress, dexId: e.dexId ?? null,
        entryTs: e.ts, fillPrice: Number(e.fillPrice), costBasisUsd: Number(e.costBasisUsd), solPriceUsd: Number(e.solPriceUsd),
      });
    } else if (e.event === 'exit') {
      const p = open.get(e.positionId);
      open.delete(e.positionId);
      closed.set(e.positionId, { ...(p || {}), positionId: e.positionId, exitTs: e.ts, exitReason: e.exitReason });
    }
  }
  return { open, closed };
}

const str = (x) => (typeof x === 'string' && x.length > 0 ? x : null);
const mintOf = (x) => str(x) ?? str(x?.mint) ?? str(x?.address) ?? str(x?.pubkey);

// A pool vault from a RugCheck market. RugCheck gives the vault address as liquidityA/liquidityB, and
// liquidityAAccount/liquidityBAccount as the parsed account ({ mint, owner, amount }) WITHOUT its address.
// Returns the address, or { owner, mint } when only the parsed account is there (the watcher then looks
// the address up with getTokenAccountsByOwner).
export function vaultOf(market, side, mint) {
  const direct = str(market[`liquidity${side}`]) ?? str(market[`liquidity${side}Account`]);
  if (direct) return direct;
  const acc = market[`liquidity${side}Account`];
  if (acc && typeof acc === 'object') {
    const a = str(acc.pubkey) ?? str(acc.address);
    if (a) return a;
    if (str(acc.owner)) return { owner: acc.owner, mint: str(acc.mint) ?? mint };
  }
  return null;
}

// Which token accounts to follow, from the RugCheck report the scanner saved for this coin
export function accountsToWatch(report, { mint, pairAddress }, opts = DEFAULTS) {
  if (!report || typeof report !== 'object') return null;
  const markets = Array.isArray(report.markets) ? report.markets : [];
  const market = markets.find((m) => m && m.pubkey === pairAddress) ?? null;
  if (!market) return null;
  let quoteVault = null;
  let baseVault = null;
    // The quote side is whatever the coin is paired with: usually WSOL, sometimes PUMP, WBTC or another coin
  const mintA = mintOf(market.mintA);
  const mintB = mintOf(market.mintB);
  let quoteMint = null;
  if (mintB === mint && mintA) { quoteMint = mintA; quoteVault = vaultOf(market, 'A', mintA); baseVault = vaultOf(market, 'B', mint); }
  else if (mintA === mint && mintB) { quoteMint = mintB; quoteVault = vaultOf(market, 'B', mintB); baseVault = vaultOf(market, 'A', mint); }
  if (!quoteVault || !baseVault) return null;

  const skip = new Set([quoteVault, baseVault, pairAddress, market.pubkey].filter((x) => typeof x === 'string'));
  // The pool's own accounts are not "holders": skip the vault owner (pool authority) too
  for (const v of [quoteVault, baseVault, market.liquidityAAccount, market.liquidityBAccount]) if (v && typeof v === 'object' && str(v.owner)) skip.add(v.owner);
  for (const k of report.knownAccounts && typeof report.knownAccounts === 'object' ? Object.keys(report.knownAccounts) : []) skip.add(k);
  const creator = typeof report.creator === 'string' ? report.creator : null;
  const holders = Array.isArray(report.topHolders) ? report.topHolders : [];
  let creatorAccount = null;
  const big = [];
  for (const h of holders) {
    if (!h || typeof h.address !== 'string' || h.address.length === 0) continue;
    if (skip.has(h.address) || (h.owner && skip.has(h.owner))) continue;
    if (creator && h.owner === creator) { creatorAccount = h.address; continue; }
    if (Number(h.pct) >= opts.minHolderPct && big.length < opts.maxHolders) big.push(h.address);
  }
  return { quoteVault, baseVault, quoteMint, creator, creatorAccount, holders: big };
}

// Tracks one position's accounts and raises the first warning sign
export class PositionWatch {
  constructor(position, accounts, opts = DEFAULTS) {
    this.p = position;
    this.a = accounts;
    this.o = opts;
    this.amount = new Map();   // account -> latest amount
    this.peak = new Map();     // account -> highest amount seen
    this.signals = [];         // every warning raised (first one is the "would sell" moment)
    this.fired = new Set();    // account+kind already reported
  }

  roleOf(account) {
    if (account === this.a.quoteVault) return 'quote';
    if (account === this.a.baseVault) return 'base';
    if (account === this.a.creatorAccount) return 'creator';
    if (this.a.holders.includes(account)) return 'holder';
    return null;
  }

  // What selling the whole position into the pool would return right now, vs its cost (e.g. -0.42 = -42%)
  exitReturn() {
    const q = this.amount.get(this.a.quoteVault);
    const b = this.amount.get(this.a.baseVault);
        // The dollar estimate below assumes a SOL pool; for other pairs only report a fully drained pool
    if (this.a.quoteMint && this.a.quoteMint !== WSOL) return q === 0 ? -1 : null;
    if (!(q > 0) || !(b > 0) || !(this.p.fillPrice > 0) || !(this.p.costBasisUsd > 0) || !(this.p.solPriceUsd > 0)) return q === 0 ? -1 : null;
    const tokens = this.p.costBasisUsd / this.p.fillPrice;
    const solOut = (q * tokens) / (b + tokens);       // constant-product pool, fees ignored
    return (solOut * this.p.solPriceUsd) / this.p.costBasisUsd - 1;
  }

  // Feed one account update. Returns a new signal or null.
  update(account, amount, tsMs) {
    const role = this.roleOf(account);
    if (role === null || !Number.isFinite(amount)) return null;
    this.amount.set(account, amount);
    const peak = Math.max(this.peak.get(account) ?? amount, amount);
    this.peak.set(account, peak);
    if (!(peak > 0)) return null;
    const dropPct = (100 * (peak - amount)) / peak;
    let kind = null;
    if (role === 'quote' && dropPct >= this.o.liqDropPct) kind = 'LIQ_DROP';
    else if (role === 'creator' && dropPct >= this.o.creatorSellPct) kind = 'CREATOR_SELL';
    else if (role === 'holder' && dropPct >= this.o.holderDumpPct) kind = 'HOLDER_DUMP';
    if (kind === null || this.fired.has(`${account}:${kind}`)) return null;
    this.fired.add(`${account}:${kind}`);
    const s = { kind, account, dropPct: Math.round(dropPct * 10) / 10, tsMs, exitReturn: this.exitReturn() };
    this.signals.push(s);
    return s;
  }
}

// Read a jsonParsed token account value -> amount (0 when the account is closed)
export function tokenAmount(value) {
  if (value === null) return 0;
  const ta = value?.data?.parsed?.info?.tokenAmount;
  if (!ta) return null;
  const n = Number(ta.uiAmountString ?? ta.uiAmount);
  return Number.isFinite(n) ? n : null;
}
