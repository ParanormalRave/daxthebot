import assert from 'node:assert';
import { evaluateScorecard } from '../summarize.js';

async function runTests() {
  const config = {
    protocol: { minTradesForVerdict: 30, minBalanceFloorUsd: 3.0 }
  };
  
  // Test 1: Inconclusive due to trade count
  const metricsInconclusive = { closedTrades: 29, minEquityCostBasisUsd: 5.0, missingDataRejectRate: 0, ataRentReleaseEvents: 29 };
  const verdict1 = evaluateScorecard(metricsInconclusive, config);
  assert.strictEqual(verdict1.verdict, 'INCONCLUSIVE', 'Must be INCONCLUSIVE if closedTrades < 30');

  // Test 2: Hard Fail due to balance floor breach
  const metricsHardFail = { closedTrades: 35, minEquityCostBasisUsd: 2.9, missingDataRejectRate: 0, ataRentReleaseEvents: 35 };
  const verdict2 = evaluateScorecard(metricsHardFail, config);
  assert.strictEqual(verdict2.verdict, 'HARD FAIL', 'Must be HARD FAIL if balance floor breached');

  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
