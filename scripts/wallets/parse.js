// Pure helpers for the wallet recorder (no network), so they can be unit-tested.

const keyOf = (k) => (typeof k === 'string' ? k : k?.pubkey);

// Wallets whose balance of `mint` went UP in this transaction = buyers.
// tx is a getTransaction result with encoding jsonParsed. exclude = Set of owners to ignore (the pool).
// Returns [{ wallet, tokens, solSpent }]
export function buyersFromTx(tx, mint, exclude = new Set()) {
  const meta = tx?.meta;
  if (!meta || meta.err) return [];
  const pre = new Map();
  for (const b of meta.preTokenBalances || []) if (b.mint === mint && b.owner) pre.set(b.owner, Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0));
  const keys = (tx.transaction?.message?.accountKeys || []).map(keyOf);
  const out = [];
  for (const b of meta.postTokenBalances || []) {
    if (b.mint !== mint || !b.owner || exclude.has(b.owner)) continue;
    const after = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0);
    const gained = after - (pre.get(b.owner) || 0);
    if (!(gained > 0)) continue;
    const i = keys.indexOf(b.owner);
    const solSpent = i >= 0 && meta.preBalances && meta.postBalances ? (meta.preBalances[i] - meta.postBalances[i]) / 1e9 : null;
    out.push({ wallet: b.owner, tokens: gained, solSpent });
  }
  return out;
}

// Who sent SOL to `wallet` in this transaction: the account that lost the most SOL while `wallet` gained.
// Returns { funder, sol } or null.
export function funderFromTx(tx, wallet) {
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const keys = (tx.transaction?.message?.accountKeys || []).map(keyOf);
  const i = keys.indexOf(wallet);
  if (i < 0) return null;
  const gained = (meta.postBalances[i] - meta.preBalances[i]) / 1e9;
  if (!(gained > 0)) return null;
  let best = null;
  keys.forEach((k, j) => {
    if (j === i) return;
    const lost = (meta.preBalances[j] - meta.postBalances[j]) / 1e9;
    if (lost > 0 && (best === null || lost > best.sol)) best = { funder: k, sol: lost };
  });
  return best;
}

// Owners that belong to the pool (vault owners, the pair itself): never counted as buyers
export function poolOwners(report, pairAddress) {
  const s = new Set([pairAddress].filter(Boolean));
  for (const m of report?.markets || []) {
    if (m?.pubkey !== pairAddress) continue;
    for (const a of [m.liquidityAAccount, m.liquidityBAccount]) if (a && typeof a === 'object' && a.owner) s.add(a.owner);
    for (const a of [m.liquidityA, m.liquidityB]) if (typeof a === 'string') s.add(a);
  }
  return s;
}
