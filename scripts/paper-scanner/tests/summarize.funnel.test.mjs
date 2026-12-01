import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)));
const root = process.cwd() + '/scripts/paper-scanner/';
const { loadConfig } = await import(root + 'config.js');
const { summarize } = await import(root + 'summarize.js');
const { config } = loadConfig();
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(ok ? 'OK  ' : 'FAIL', name); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-'));
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const src = { discoverySource: 'geckoterminal_new_pools', dexId: 'pumpswap' };
fs.writeFileSync(path.join(dir, 'obs.jsonl'), lines([
  { ...src, mint: 'A', tracked: true },
  { ...src, mint: 'B', tracked: true },
  { event: 'entry_final', mint: 'A', state: 'closed' },
  { event: 'rugcheck_attempt', mint: 'A', status: 'unavailable' },
  { event: 'candidate_check', ...src, mint: 'A', passed: true, securityStatus: 'none' },
  { event: 'candidate_check', ...src, mint: 'A', passed: true, securityStatus: 'rejected' },
  { event: 'candidate_check', ...src, mint: 'B', passed: false, securityStatus: 'none' },
  { event: 'candidate_check', ...src, mint: 'C', passed: true, securityStatus: 'none' },
]));
fs.writeFileSync(path.join(dir, 'trades.jsonl'), '');
fs.writeFileSync(path.join(dir, 'snaps.jsonl'), '');
const cfg = { ...config, paths: { ...config.paths, tradesLog: path.join(dir, 'trades.jsonl'), observationsLog: path.join(dir, 'obs.jsonl'), snapshotsLog: path.join(dir, 'snaps.jsonl'), stateFile: path.join(dir, 'state.json') } };
const report = await summarize(cfg, { nowIso: '2026-11-01T00:00:00Z' });
const f = report.funnel.totals;
check('1 only discovery rows count as discovered (entry_final and rugcheck_attempt do not): 2', f.discovered === 2);
check('2 entryFilterPassed counts mints that EVER passed the filter (A and C): 2', f.entryFilterPassed === 2);
check('3 securityChecked counts mints with a real security result (A rejected): 1', f.securityChecked === 1);
check('4 nothing passed security and nothing was opened', f.securityPassed === 0 && f.positionOpened === 0);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL OK' : failures + ' FAILED');
process.exitCode = failures ? 1 : 0;
