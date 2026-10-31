import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { buildMetrics } = await import(root + 'summarize.js');
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-9;
const base = { discoverySource: 'geckoterminal_new_pools', dexId: 'pumpswap' };
const trades = [
  { ...base, event: 'entry', positionId: 'A:1000', mint: 'A' },
  { ...base, event: 'partial_exit', positionId: 'A:1000', mint: 'A', exitReason: 'TAKE_PROFIT_1', pnlUsd: 1.3 },
  { ...base, event: 'exit', positionId: 'A:1000', mint: 'A', exitReason: 'TRAILING_STOP', pnlUsd: -0.2 },
  { ...base, event: 'entry', positionId: 'B:2000', mint: 'B' },
  { ...base, event: 'exit', positionId: 'B:2000', mint: 'B', exitReason: 'HARD_STOP', pnlUsd: -0.5 },
];
const m = buildMetrics({ trades, state: {} });
// Hand arithmetic: position A nets 1.3 - 0.2 = +1.1 (a win); position B nets -0.5 (a loss). Total 0.6, average 0.3, profit factor 1.1 / 0.5 = 2.2.
check('1 two positions are two closed trades (not three rows)', m.closedTrades === 2);
check('2 one win and one loss', m.wins === 1 && m.losses === 1);
check('3 total pnl is 0.6', near(m.totalPnlUsd, 0.6));
check('4 expectancy per position is 0.3', near(m.expectancyUsdPerTrade, 0.3));
check('5 profit factor is 1.1 / 0.5 = 2.2', near(m.profitFactor, 2.2));
check('6 the final reason of A is TRAILING_STOP and TAKE_PROFIT_1 is not a final reason', m.exitReasonCounts.TRAILING_STOP === 1 && !m.exitReasonCounts.TAKE_PROFIT_1);
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
