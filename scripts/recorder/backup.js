// Recorder backup, run every 6 hours by systemd (deploy/dax-backup.timer).
// Each run uploads only what is NEW since the last successful run (an incremental chunk),
// gzipped and split into parts under the free plan's 50 MB file limit, into a weekly folder:
//   recorder-backups/week-2026-W49/20261202T0605Z_s1-540000.db.gz.part00
// Only the newest KEEP_WEEKS week folders stay in Supabase; your laptop keeps everything.
//
// Usage (from the project folder):  node scripts/recorder/backup.js
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { openDb, DATA_DIR, DB_PATH, SCHEMA } from './schema.js';
import { upload, list, remove, weekFolder } from './storage.js';

const PART_BYTES = 45 * 1024 * 1024;
const KEEP_WEEKS = Number(process.env.RECORDER_KEEP_WEEKS || 4);
const STATE_PATH = path.join(DATA_DIR, 'backup-state.json');
const WORK_DIR = path.join(DATA_DIR, 'backup-tmp');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').slice(0, 15) + 'Z';

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return { lastSnapshotId: 0, lastTokensMs: 0 }; }
}

// Copy new snapshots and changed tokens into a standalone chunk database
function exportChunk(state, chunkPath) {
  const db = openDb(DB_PATH);           // read only in practice; WAL lets the recorder keep writing
  try {
    const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM snapshots').get().m;
    const nowMs = Date.now();
    db.exec(`ATTACH DATABASE '${chunkPath.replace(/'/g, "''")}' AS chunk`);
    // Same tables in the chunk (schema statements re-targeted at the attached database)
    const chunkSchema = SCHEMA
      .replace(/CREATE TABLE IF NOT EXISTS (\w+)/g, 'CREATE TABLE IF NOT EXISTS chunk.$1')
      .replace(/CREATE INDEX IF NOT EXISTS (\w+) ON/g, 'CREATE INDEX IF NOT EXISTS chunk.$1 ON');
    db.exec(chunkSchema);
    db.exec('BEGIN');
    const snaps = db.prepare('INSERT INTO chunk.snapshots SELECT * FROM main.snapshots WHERE id > ? AND id <= ?')
      .run(state.lastSnapshotId, maxId).changes;
    // 10-minute overlap so a token row written during the previous run is never missed;
    // restore.js replaces token rows, so overlap is harmless
    const toks = db.prepare('INSERT INTO chunk.tokens SELECT * FROM main.tokens WHERE updated_ms > ?')
      .run(Math.max(0, state.lastTokensMs - 600_000)).changes;
    db.prepare("INSERT INTO chunk.meta(key, value) VALUES ('chunk', ?)")
      .run(JSON.stringify({ fromSnapshotId: state.lastSnapshotId + 1, toSnapshotId: maxId, tokensUpTo: nowMs, createdMs: nowMs }));
    db.exec('COMMIT');
    db.exec('DETACH DATABASE chunk');
    return { maxId, nowMs, snaps, toks };
  } finally {
    db.close();
  }
}

async function gzipFile(src, dest) {
  await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 9 }), fs.createWriteStream(dest));
}

// Delete week folders beyond the newest KEEP_WEEKS
async function prune() {
  const weeks = (await list('')).filter((e) => e.id === null && /^week-\d{4}-W\d{2}$/.test(e.name)).map((e) => e.name).sort();
  const old = weeks.slice(0, Math.max(0, weeks.length - KEEP_WEEKS));
  for (const week of old) {
    const files = (await list(week)).filter((e) => e.id !== null).map((e) => `${week}/${e.name}`);
    await remove(files);
    log(`pruned ${week} (${files.length} files) from Supabase; your laptop copy keeps it`);
  }
}

async function main() {
  if (!fs.existsSync(DB_PATH)) throw new Error(`no recorder database at ${DB_PATH}`);
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });

  const state = readState();
  const chunkDb = path.join(WORK_DIR, 'chunk.db');
  const { maxId, nowMs, snaps, toks } = exportChunk(state, chunkDb);
  if (snaps === 0 && toks === 0) {
    log('nothing new since the last backup');
    await prune();
    return;
  }

  const gz = `${chunkDb}.gz`;
  await gzipFile(chunkDb, gz);
  const data = fs.readFileSync(gz);
  const base = `${weekFolder(nowMs)}/${stamp(nowMs)}_s${state.lastSnapshotId + 1}-${maxId}.db.gz`;
  const parts = Math.max(1, Math.ceil(data.length / PART_BYTES));
  for (let i = 0; i < parts; i += 1) {
    const name = `${base}.part${String(i).padStart(2, '0')}`;
    await upload(name, data.subarray(i * PART_BYTES, (i + 1) * PART_BYTES));
  }
  // Only advance after every part is up; a failed run is simply included in the next one
  fs.writeFileSync(STATE_PATH, JSON.stringify({ lastSnapshotId: maxId, lastTokensMs: nowMs, lastBackupMs: nowMs, lastObject: base }, null, 2));
  log(`uploaded ${base} in ${parts} part(s), ${(data.length / 1048576).toFixed(1)} MiB: ${snaps} snapshots, ${toks} token rows`);
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  await prune();
}

main().catch((err) => {
  log('BACKUP FAILED:', err?.message || err);
  process.exit(1);
});
