import test from 'node:test';
import assert from 'node:assert/strict';
import { WSOL, openPositions, accountsToWatch, PositionWatch, tokenAmount } from '../core.js';

const MINT = 'MintAAAA';
const PAIR = 'PairBBBB';
const report = {
  creator: 'CreatorWallet',
  markets: [{ pubkey: PAIR, mintA: MINT, mintB: WSOL, liquidityAAccount: 'BaseVault', liquidityBAccount: 'QuoteVault', mintLPAccount: 'LpAcc' }],
  topHolders: [
    { address: 'BaseVault', owner: PAIR, pct: 60 },          // the pool itself: skipped
    { address: 'CreatorTA', owner: 'CreatorWallet', pct: 8 },
    { address: 'Whale1', owner: 'W1', pct: 5 },
    { address: 'Small', owner: 'S1', pct: 0.5 },             // below 2%: skipped
  ],
  knownAccounts: { LpAcc: { name: 'lp', type: 'AMM' } },
};
const pos = { positionId: 'p1', mint: MINT, pairAddress: PAIR, fillPrice: 0.0001, costBasisUsd: 1.7, solPriceUsd: 100 };

test('open positions: entries without a final exit', () => {
  const lines = [
    JSON.stringify({ event: 'entry', positionId: 'a', mint: 'm1', pairAddress: 'x', ts: 't1' }),
    JSON.stringify({ event: 'entry', positionId: 'b', mint: 'm2', pairAddress: 'y', ts: 't2' }),
    JSON.stringify({ event: 'partial_exit', positionId: 'a', ts: 't3' }),
    JSON.stringify({ event: 'exit', positionId: 'b', exitReason: 'RUG', ts: 't4' }),
    'not json',
  ];
  const { open, closed } = openPositions(lines);
  assert.deepEqual([...open.keys()], ['a']);
  assert.equal(closed.get('b').exitReason, 'RUG');
});

test('accounts come from the RugCheck report: vaults, creator, big holders (not the pool)', () => {
  const a = accountsToWatch(report, pos);
  assert.equal(a.quoteVault, 'QuoteVault');
  assert.equal(a.baseVault, 'BaseVault');
  assert.equal(a.creatorAccount, 'CreatorTA');
  assert.deepEqual(a.holders, ['Whale1']);
});

test('real RugCheck shape: vault address in liquidityA/B, parsed account objects without an address', () => {
  const real = {
    creator: 'CreatorWallet',
    markets: [{ pubkey: PAIR, mintA: MINT, mintB: WSOL, liquidityA: 'BaseVault', liquidityB: 'QuoteVault',
      liquidityAAccount: { mint: MINT, owner: 'PoolAuth', amount: 5 }, liquidityBAccount: { mint: WSOL, owner: 'PoolAuth', amount: 7 } }],
    topHolders: [{ address: 'Whale1', owner: 'W1', pct: 5 }, { address: 'PoolTA', owner: 'PoolAuth', pct: 40 }],
  };
  const a = accountsToWatch(real, pos);
  assert.equal(a.quoteVault, 'QuoteVault');
  assert.equal(a.baseVault, 'BaseVault');
  assert.deepEqual(a.holders, ['Whale1']);   // the pool's own account is not a "holder"
});

test('only parsed account objects: returns { owner, mint } so the watcher can look the address up', () => {
  const r = { markets: [{ pubkey: PAIR, mintA: MINT, mintB: WSOL,
    liquidityAAccount: { mint: MINT, owner: 'PoolAuth' }, liquidityBAccount: { mint: WSOL, owner: 'PoolAuth' } }] };
  const a = accountsToWatch(r, pos);
  assert.deepEqual(a.quoteVault, { owner: 'PoolAuth', mint: WSOL });
  assert.deepEqual(a.baseVault, { owner: 'PoolAuth', mint: MINT });
});

test('no matching SOL market -> not watchable', () => {
  assert.equal(accountsToWatch(report, { mint: MINT, pairAddress: 'Other' }), null);
  assert.equal(accountsToWatch(null, pos), null);
});

test('liquidity pulled: one LIQ_DROP signal, and selling into the drained pool is a big loss', () => {
  const w = new PositionWatch(pos, accountsToWatch(report, pos));
  w.update('QuoteVault', 200, 1);          // 200 SOL
  w.update('BaseVault', 1_000_000_000, 1);
  assert.equal(w.update('QuoteVault', 150, 2), null);   // -25%: not yet
  const s = w.update('QuoteVault', 2, 3);               // -99%
  assert.equal(s.kind, 'LIQ_DROP');
  assert.ok(s.exitReturn < -0.9);
  assert.equal(w.update('QuoteVault', 1, 4), null);     // reported once only
});

test('creator selling and whale dumping are flagged at their own thresholds', () => {
  const w = new PositionWatch(pos, accountsToWatch(report, pos));
  w.update('CreatorTA', 1000, 1);
  assert.equal(w.update('CreatorTA', 850, 2), null);     // -15%
  assert.equal(w.update('CreatorTA', 790, 3).kind, 'CREATOR_SELL');   // -21%
  w.update('Whale1', 500, 1);
  assert.equal(w.update('Whale1', 300, 2), null);        // -40%
  assert.equal(w.update('Whale1', 200, 3).kind, 'HOLDER_DUMP');       // -60%
});

test('exit return on a healthy pool is close to the fill', () => {
  const w = new PositionWatch(pos, accountsToWatch(report, pos));
  // price = 100 SOL / 100,000,000 tokens = 1e-6 SOL = $0.0001, same as the fill
  w.update('QuoteVault', 100, 1);
  w.update('BaseVault', 100_000_000, 1);
  assert.ok(Math.abs(w.exitReturn()) < 0.01);
});

test('token amounts from jsonParsed values; a closed account reads as 0', () => {
  assert.equal(tokenAmount({ data: { parsed: { info: { tokenAmount: { uiAmountString: '12.5' } } } } }), 12.5);
  assert.equal(tokenAmount(null), 0);
  assert.equal(tokenAmount({ data: 'raw' }), null);
});

test('non-SOL pair (e.g. PUMP or WBTC quote) is watched; dollar estimate only when drained', () => {
  const PUMP = 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn';
  const r = { markets: [{ pubkey: PAIR, mintA: MINT, mintB: PUMP, liquidityA: 'BaseVault', liquidityB: 'PumpVault' }] };
  const a = accountsToWatch(r, pos);
  assert.equal(a.quoteVault, 'PumpVault');
  assert.equal(a.baseVault, 'BaseVault');
  assert.equal(a.quoteMint, PUMP);
  const w = new PositionWatch(pos, a);
  w.update('PumpVault', 1000, 1);
  w.update('BaseVault', 1_000_000, 1);
  const s = w.update('PumpVault', 100, 2);
  assert.equal(s.kind, 'LIQ_DROP');
  assert.equal(s.exitReturn, null);
  assert.equal(w.update('PumpVault', 0, 3), null);
  assert.equal(w.exitReturn(), -1);
});
