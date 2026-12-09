// Devnet test of the real /withdraw code path (prepareWithdraw + executeWithdraw).
// usage: npm run withdraw:devnet -- <toAddress> <sol|all>
// devnet is hard-coded on purpose. This script can never touch mainnet.
import { Connection, clusterApiUrl } from "@solana/web3.js";
import { prepareWithdraw, executeWithdraw } from "../src/lib/withdraw.js";

const [toAddress, amount] = process.argv.slice(2);
if (!toAddress || !amount) {
  console.log("usage: npm run withdraw:devnet -- <toAddress> <sol|all>");
  process.exit(1);
}

const conn = new Connection(clusterApiUrl("devnet"), "confirmed");
const owner = Number(process.env.OwnerId);

const p = await prepareWithdraw(owner, toAddress, amount, conn);
console.log("prepare:", p.ok ? { to: p.to, sol: p.lamports / 1e9, balance: p.balance / 1e9 } : p.error);
if (!p.ok) process.exit(1);

const r = await executeWithdraw(owner, { to: p.to, lamports: p.lamports }, { conn, log: false });
console.log("execute:", r);
if (r.signature) console.log(`https://solscan.io/tx/${r.signature}?cluster=devnet`);
process.exit(r.ok ? 0 : 1);
