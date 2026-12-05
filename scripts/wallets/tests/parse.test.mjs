import test from 'node:test';
import assert from 'node:assert/strict';
import { buyersFromTx, funderFromTx, poolOwners } from '../parse.js';

const MINT = 'Mint1';
const bal = (owner, amt) => ({ mint: MINT, owner, uiTokenAmount: { uiAmountString: String(amt) } });

test('a buy: the wallet whose token balance went up is the buyer; the pool is ignored', () => {
  const tx = {
    transaction: { message: { accountKeys: [{ pubkey: 'Buyer1' }, { pubkey: 'PoolAuth' }] } },
    meta: { err: null, preBalances: [5e9, 100e9], postBalances: [4e9, 101e9],
      preTokenBalances: [bal('PoolAuth', 1000)], postTokenBalances: [bal('Buyer1', 10), bal('PoolAuth', 990)] },
  };
  const b = buyersFromTx(tx, MINT, new Set(['PoolAuth']));
  assert.equal(b.length, 1);
  assert.equal(b[0].wallet, 'Buyer1');
  assert.equal(b[0].tokens, 10);
  assert.equal(b[0].solSpent, 1);
});

test('a sell is not a buy, and failed transactions are ignored', () => {
  const sell = { transaction: { message: { accountKeys: ['Seller'] } },
    meta: { err: null, preBalances: [1], postBalances: [2], preTokenBalances: [bal('Seller', 10)], postTokenBalances: [bal('Seller', 0)] } };
  assert.deepEqual(buyersFromTx(sell, MINT), []);
  const failed = { meta: { err: { InstructionError: [] } } };
  assert.deepEqual(buyersFromTx(failed, MINT), []);
});

test('funder: who sent SOL into the wallet in its first transaction', () => {
  const tx = { transaction: { message: { accountKeys: ['Exchange', 'Creator', 'System'] } },
    meta: { err: null, preBalances: [100e9, 0, 1], postBalances: [97.99e9, 2e9, 1] } };
  const f = funderFromTx(tx, 'Creator');
  assert.equal(f.funder, 'Exchange');
  assert.ok(Math.abs(f.sol - 2.01) < 1e-9);
  assert.equal(funderFromTx(tx, 'Nobody'), null);
});

test('pool owners come from the report market for this pair', () => {
  const report = { markets: [{ pubkey: 'Pair', liquidityA: 'VaultA', liquidityAAccount: { owner: 'PoolAuth' }, liquidityBAccount: { owner: 'PoolAuth' } }] };
  const s = poolOwners(report, 'Pair');
  assert.ok(s.has('Pair') && s.has('PoolAuth') && s.has('VaultA'));
});
