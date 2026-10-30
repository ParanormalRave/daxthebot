import assert from 'node:assert';
import { addEntry, pickTradablePair } from '../watchlist.js';

const config = {
  watchlist: { maxTrackedConcurrently: 2 },
  filters: { tradableDexIds: ['raydium', 'pumpswap'] }
};

async function runTests() {
  const state = { watchlist: {}, counters: { droppedCapReached: 0 } };
  const nowMs = 1000000;

  // Test 1: Capacity Limit
  addEntry(state, config, 'MINT1', 'gecko', nowMs);
  addEntry(state, config, 'MINT2', 'gecko', nowMs);
  addEntry(state, config, 'MINT3', 'gecko', nowMs); // Should be dropped

  assert.strictEqual(Object.keys(state.watchlist).length, 2, 'Should not exceed max capacity');
  assert.strictEqual(state.counters.droppedCapReached, 1, 'Should bump droppedCapReached counter');

  // Test 2: Pick Tradable Pair
  const pairs = [
    { chainId: 'solana', dexId: 'pumpfun', liquidity: { usd: 50000 } }, // Not tradable
    { chainId: 'ethereum', dexId: 'raydium', liquidity: { usd: 50000 } }, // Wrong chain
    { chainId: 'solana', dexId: 'raydium', liquidity: { usd: 1000 }, pairCreatedAt: 123 }, // Tradable but low liq
    { chainId: 'solana', dexId: 'pumpswap', liquidity: { usd: 5000 }, pairCreatedAt: 123 } // Winner
  ];
  
  const winner = pickTradablePair(pairs, config);
  assert.strictEqual(winner.dexId, 'pumpswap', 'Should pick highest liquidity from allowed DEXs');

  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
