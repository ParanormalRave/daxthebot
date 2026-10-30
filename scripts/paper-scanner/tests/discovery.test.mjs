import assert from 'node:assert';
import { runDiscovery } from '../discovery.js';

const config = { discovery: { minReserveUsdToTrack: 3000 } };
const state = { 
  dedupe: { mints: {}, pools: {} }, 
  counters: { poolsDroppedBelowMinReserve: 0, feedGapSuspected: 0 } 
};
const nowMs = 1000000;
let fetchedPages = 0;

// Fake HTTP client
const http = {
  geckoNewPools: async (page) => {
    fetchedPages++;
    return {
      ok: true,
      data: {
        data: [{
          relationships: {
            base_token: { data: { id: 'solana_MINT123' } },
            dex: { data: { id: 'raydium' } }
          },
          attributes: {
            pool_created_at: new Date(nowMs - 50000).toISOString(),
            reserve_in_usd: '1000', // Below 3000 reserve
            fdv_usd: '50000',
            address: 'POOL123'
          }
        }]
      }
    };
  },
  dexProfiles: async () => ({ ok: true, data: [] })
};

async function runTests() {
  const result = await runDiscovery(state, config, http, { nowFn: () => nowMs, sleepFn: async () => {} });
  
  // Hand-computed expected values based on SPEC
  assert.strictEqual(fetchedPages, 1, 'Should fetch pages');
  assert.strictEqual(state.counters.poolsDroppedBelowMinReserve, 1, 'Should drop pool below 3000 reserve');
  assert.strictEqual(state.dedupe.mints['MINT123'], true, 'Mint should be recorded in dedupe even if dropped');
  
  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
