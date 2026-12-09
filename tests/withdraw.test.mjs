import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { planWithdraw, checkDestination, LAMPORTS, FEE_LAMPORTS } from "../src/lib/withdrawPlan.js";

const BUF = 0.01 * LAMPORTS;

test("amount: leaves the fee buffer", () => {
  const r = planWithdraw({ balance: 1 * LAMPORTS, amountArg: "0.5", openPositions: 0, buffer: BUF });
  assert.equal(r.ok, true);
  assert.equal(r.lamports, 0.5 * LAMPORTS);
});

test("amount: refused when it would eat the buffer", () => {
  const r = planWithdraw({ balance: 1 * LAMPORTS, amountArg: "0.995", openPositions: 0, buffer: BUF });
  assert.equal(r.ok, false);
});

test("amount: rejects zero, negative and text", () => {
  for (const a of ["0", "-1", "abc", "", undefined]) {
    assert.equal(planWithdraw({ balance: LAMPORTS, amountArg: a, openPositions: 0, buffer: BUF }).ok, false, String(a));
  }
});

test("all: empties the wallet minus the fee when nothing is open", () => {
  const r = planWithdraw({ balance: 1 * LAMPORTS, amountArg: "ALL", openPositions: 0, buffer: BUF });
  assert.equal(r.ok, true);
  assert.equal(r.lamports, LAMPORTS - FEE_LAMPORTS);
});

test("all: refused while a real position is open", () => {
  assert.equal(planWithdraw({ balance: LAMPORTS, amountArg: "all", openPositions: 1, buffer: BUF }).ok, false);
});

test("all: refused when only the fee is left", () => {
  assert.equal(planWithdraw({ balance: FEE_LAMPORTS, amountArg: "all", openPositions: 0, buffer: BUF }).ok, false);
});

test("destination: a normal wallet address is accepted", () => {
  const to = Keypair.generate().publicKey.toString();
  const r = checkDestination(to, Keypair.generate().publicKey.toString());
  assert.deepEqual(r, { ok: true, to });
});

test("destination: garbage, own wallet and program addresses are refused", () => {
  const own = Keypair.generate().publicKey.toString();
  assert.equal(checkDestination("not-an-address", own).ok, false);
  assert.equal(checkDestination(own, own).ok, false);
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from("x")], new PublicKey("11111111111111111111111111111111"));
  assert.equal(checkDestination(pda.toString(), own).ok, false);
});
