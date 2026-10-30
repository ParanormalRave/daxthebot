import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { summarize, formatReport } from './summarize.js';
import { atomicWriteJson, isNonEmptyString } from './util.js';

const CONFIG_PATH = 'scripts/paper-scanner/config.json';

// Load the frozen config, summarize the logs and write summaryFile
export async function main() {
  const { config } = loadConfig(CONFIG_PATH);
  if (!isNonEmptyString(config.paths?.summaryFile)) {
    throw new Error('config.paths.summaryFile is missing');
  }
  const report = await summarize(config, { nowIso: new Date().toISOString() });
  atomicWriteJson(config.paths.summaryFile, report);
  console.log(formatReport(report));
  return { report, outputPath: config.paths.summaryFile };
}

// Run only when this file is executed directly, never on import
const invokedDirectly =
  Array.isArray(process.argv) &&
  isNonEmptyString(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[SUMMARY-CLI] ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
