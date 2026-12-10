import { PublicKey } from "@solana/web3.js";

// Pure helpers for /withdraw: no network, no database, no secrets, so they can be unit tested.
export const LAMPORTS = 1_000_000_000;
export const FEE_LAMPORTS = 5_000; // one signature on Solana
const BUFFER_LAMPORTS = Math.round(
  Number(process.env.REAL_MIN_SOL_BUFFER || 0.01) * LAMPORTS,
);

// Pure: decide how many lamports to send. No network, so it can be unit tested.
// "all" empties the wallet, but only when no real position is open
// (open positions need SOL for the fee to sell them).
export function planWithdraw({ balance, amountArg, openPositions, buffer = BUFFER_LAMPORTS }) {
  const arg = String(amountArg ?? "").trim().toLowerCase();
  if (arg === "all") {
    if (openPositions > 0)
      return { ok: false, error: `You have ${openPositions} open real position(s). Sell them first, or withdraw an amount that leaves ${buffer / LAMPORTS} SOL for fees.` };
    const lamports = balance - FEE_LAMPORTS;
    if (lamports <= 0) return { ok: false, error: "Nothing to withdraw: the balance only covers the fee." };
    return { ok: true, lamports };
  }
  const sol = Number(arg);
  if (!Number.isFinite(sol) || sol <= 0)
    return { ok: false, error: "Amount must be a number of SOL above 0, or the word all." };
  const lamports = Math.round(sol * LAMPORTS);
  if (lamports + FEE_LAMPORTS + buffer > balance)
    return { ok: false, error: `Not enough SOL. Balance ${(balance / LAMPORTS).toFixed(4)}; a withdrawal must leave ${(buffer / LAMPORTS).toFixed(4)} SOL for fees (or use all).` };
  return { ok: true, lamports };
}

// Pure: read WITHDRAW_ALLOWLIST ("addr1,addr2"). Spaces and empty entries are ignored;
// entries that are not valid addresses are returned in "bad" so they can be reported.
export function parseAllowlist(value) {
  const good = new Set();
  const bad = [];
  for (const raw of String(value ?? "").split(",")) {
    const a = raw.trim();
    if (!a) continue;
    try {
      good.add(new PublicKey(a).toString());
    } catch {
      bad.push(a);
    }
  }
  return { good, bad };
}

// Pure: is this a normal wallet address we may send to?
// The allowlist is required: with no allowlist, nothing can be withdrawn (fail closed),
// so someone who takes over the Telegram account can only send money to the owner's own addresses.
export function checkDestination(toStr, ownAddress, allowlist) {
  let to;
  try {
    to = new PublicKey(String(toStr ?? "").trim());
  } catch {
    return { ok: false, error: "That is not a valid Solana address." };
  }
  if (to.toString() === ownAddress)
    return { ok: false, error: "That is Dax's own wallet." };
  if (!PublicKey.isOnCurve(to.toBytes()))
    return { ok: false, error: "That address belongs to a program, not a wallet. Send to a normal wallet address." };
  if (!allowlist || allowlist.size === 0)
    return { ok: false, error: "No withdrawal addresses are set. Add WITHDRAW_ALLOWLIST to .env on the server first." };
  if (!allowlist.has(to.toString()))
    return { ok: false, error: "That address is not on the withdrawal allowlist. Only addresses in WITHDRAW_ALLOWLIST on the server can receive SOL." };
  return { ok: true, to: to.toString() };
}
