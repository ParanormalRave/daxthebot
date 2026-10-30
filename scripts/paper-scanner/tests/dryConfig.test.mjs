import assert from 'node:assert';
import { runDryCheck } from '../dryConfig.js';

const config = {
  paper: { tradeSizeUsd: 1.7, minSolGasBufferUsd: 0.6, startingCashUsd: 5.0, ataRentSol: 0.002 },
  solPriceUsdFallback: 150,
  rateLimits: { geckoTerminalMaxReqPerMin: 10, dexScreenerPairsMaxReqPerMin: 10 },
  discovery: { geckoTerminalNewPools: { pages: 2 } },
  watchlist: { pollIntervalSecByState: { launchpadFirst60Min: 10, launchpadAfter60Min: 60, ammCandidate: 10 } }
};

const fixtureConfig = { ...config };

async function runTests() {
  const result = runDryCheck(config, fixtureConfig);
  
  assert.strictEqual(result.fatalCount, 0, 'Should pass basic budget checks');
  assert.ok(result.budget.secondPositionAllowed === false, 'Should deny 2nd position due to buffer limits');
  
  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
