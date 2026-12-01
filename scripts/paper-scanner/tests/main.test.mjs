import assert from 'node:assert';
import { parseFlags, runCycle } from '../main.js';

async function runTests() {
  // Test 1: CLI Flags
  const flags1 = parseFlags(['node', 'main.js', '--once', '--accept-config-change']);
  assert.strictEqual(flags1.once, true, '--once should be true');
  assert.strictEqual(flags1.acceptConfigChange, true, '--accept-config-change should be true');
  
  const flags2 = parseFlags(['node', 'main.js']);
  assert.strictEqual(flags2.once, false, 'Flags should default to false');

  // Test 2: Unknown flag throws
  assert.throws(() => { parseFlags(['node', 'main.js', '--unknown-flag']); }, /unknown flag/i);

  console.log('ALL OK');
}

runTests().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
