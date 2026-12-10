import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { connection } from "./solana.js";
import { db } from "./postgres.js";
import { redis } from "./redis.js";
import { getWallet } from "./walletDb.js";
import { loadKeypair, logTrade, waitForSignature } from "./realTrading.js";
import { acquireTradeLock, releaseTradeLock } from "./realLimits.js";
import { LAMPORTS, FEE_LAMPORTS, planWithdraw, checkDestination, parseAllowlist } from "./withdrawPlan.js";

// Read on every call, so a change to .env takes effect after a restart and never needs code
export function getAllowlist() {
  return parseAllowlist(process.env.WITHDRAW_ALLOWLIST).good;
}

const SOL_MINT = "So11111111111111111111111111111111111111112";

// Step 1: check everything and return what would be sent. Sends nothing.
export async function prepareWithdraw(userId, toStr, amountArg, conn = connection) {
  const row = await getWallet(userId);
  if (!row) return { ok: false, error: "You have no wallet yet. Send /wallet first." };
  const dest = checkDestination(toStr, row.public_key, getAllowlist());
  if (!dest.ok) return dest;
  const balance = await conn.getBalance(new PublicKey(row.public_key));
  const { rows } = await db.query(
    "SELECT count(*)::int AS n FROM real_positions WHERE telegram_user_id = $1 AND status = 'open'",
    [userId],
  );
  const plan = planWithdraw({ balance, amountArg, openPositions: rows[0].n });
  if (!plan.ok) return plan;
  return { ok: true, to: dest.to, lamports: plan.lamports, balance };
}

// A withdrawal waiting for the confirm tap: expires in 2 minutes, usable once
export async function setPendingWithdraw(userId, w) {
  await redis.set(`withdraw:${userId}`, JSON.stringify(w), { ex: 120 });
}
export async function takePendingWithdraw(userId) {
  const d = await redis.getdel(`withdraw:${userId}`);
  if (typeof d === "object" && d !== null) return d;
  return d ? JSON.parse(d) : null;
}
export async function clearPendingWithdraw(userId) {
  await redis.del(`withdraw:${userId}`);
}

// Step 2: send it. Works even while real trading is switched off:
// getting money out must always be possible.
export async function executeWithdraw(userId, { to, lamports }, { conn = connection, log = true } = {}) {
  if (!(await acquireTradeLock(userId)))
    return { ok: false, error: "A real trade is still running. Wait for it to finish." };
  let signature;
  try {
    const keypair = await loadKeypair(userId);
    // checked again at send time: the pending withdrawal sat in Redis for up to 2 minutes
    const dest = checkDestination(to, keypair.publicKey.toString(), getAllowlist());
    if (!dest.ok) return { ok: false, error: `${dest.error} Nothing was sent.` };
    const balance = await conn.getBalance(keypair.publicKey);
    if (lamports + FEE_LAMPORTS > balance)
      return { ok: false, error: "The balance changed and no longer covers this withdrawal. Nothing was sent." };

    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: keypair.publicKey, blockhash, lastValidBlockHeight }).add(
      SystemProgram.transfer({ fromPubkey: keypair.publicKey, toPubkey: new PublicKey(to), lamports }),
    );
    tx.sign(keypair);
    signature = await conn.sendRawTransaction(tx.serialize());

    const chain = await waitForSignature(signature, 45_000, conn);
    const status = chain === "landed" ? "success" : chain === "failed" ? "failed" : "unknown";
    if (log)
      await logTrade({ userId, side: "withdraw", tokenAddress: SOL_MINT, symbol: "SOL", solLamports: lamports, signature, status, error: `to ${to}` });
    if (status === "success") return { ok: true, signature, sol: lamports / LAMPORTS };
    if (status === "failed") return { ok: false, signature, error: "The withdrawal failed on-chain. Nothing was sent." };
    return { ok: false, unknown: true, signature, error: "Could not confirm the withdrawal yet. Check Solscan before trying again." };
  } catch (err) {
    console.error("withdraw error:", err.message);
    if (signature)
      return { ok: false, unknown: true, signature, error: "Something went wrong after sending. Check Solscan before trying again." };
    return { ok: false, error: "Something went wrong before sending. Nothing was sent." };
  } finally {
    await releaseTradeLock(userId);
  }
}
