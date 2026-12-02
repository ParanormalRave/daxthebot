// Rebuild one full recorder database from backup chunks (laptop or a new box).
//   node scripts/recorder/restore.js [backupsFolder] [outputDb]
// Defaults: ~/dax-backups  ->  ~/dax-backups/recorder-restored.db
// To restore on a new box: pull the chunks there, run this, then move the result to
// data/recorder/recorder.db before starting the recorder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDb, inTransaction } from './schema.js';

const src = process.argv[2] || path.join(os.homedir(), 'dax-backups');
const out = process.argv[3] || path.join(src, 'recorder-restored.db');

function chunkGroups() {
  const groups = new Map();   // "week/base.db.gz" -> [part files]
  for (const week of fs.readdirSync(src).filter((d) => d.startsWith('week-')).sort()) {
    for (const f of fs.readdirSync(path.join(src, week)).sort()) {
      const m = f.match(/^(.*\.db\.gz)\.part(\d+)$/);
      if (!m) continue;
      const key = `${week}/${m[1]}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(path.join(src, week, f));
    }
  }
  // Chunk names start with a UTC timestamp, so sorting by name is chronological
  return [...groups.entries()].sort((a, b) => path.basename(a[0]).localeCompare(path.basename(b[0])));
}

function main() {
  if (fs.existsSync(out)) throw new Error(`${out} already exists; move it away or pick another output path`);
  const groups = chunkGroups();
  if (groups.length === 0) throw new Error(`no backup chunks found in ${src}`);
  const db = openDb(out);
  const tmp = `${out}.chunk-tmp`;
  let snaps = 0;
  for (const [name, parts] of groups) {
    fs.writeFileSync(tmp, zlib.gunzipSync(Buffer.concat(parts.sort().map((p) => fs.readFileSync(p)))));
    db.exec(`ATTACH DATABASE '${tmp.replace(/'/g, "''")}' AS c`);
    inTransaction(db, () => {
      snaps += db.prepare('INSERT OR IGNORE INTO main.snapshots SELECT * FROM c.snapshots').run().changes;
      db.prepare('INSERT OR REPLACE INTO main.tokens SELECT * FROM c.tokens').run();
    });
    db.exec('DETACH DATABASE c');
    console.log(`merged ${name}`);
  }
  fs.rmSync(tmp, { force: true });
  const t = db.prepare('SELECT COUNT(*) AS n FROM tokens').get().n;
  db.close();
  console.log(`restored ${groups.length} chunk(s): ${t} tokens, ${snaps} snapshots -> ${out}`);
}

main();
