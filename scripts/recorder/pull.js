// LAPTOP: download every recorder backup chunk you don't have yet into ~/dax-backups,
// keeping the same weekly folders. Supabase keeps only the last few days; this copy keeps everything.
// After a good pull it tells the VPS (via LAPTOP_MARKER) which chunks are safe to remove from the cloud.
// Run from your laptop clone, which has SUPABASE_URL and SUPABASE_SECRET_KEY in .env:
//   node scripts/recorder/pull.js            (or: node scripts/recorder/pull.js /other/folder)
// Then rebuild one full database when you need it:
//   node scripts/recorder/restore.js
import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list, download, upload } from './storage.js';
import { LAPTOP_MARKER, newestChunkMs } from './retention.js';

const dest = process.argv[2] || path.join(os.homedir(), 'dax-backups');

async function main() {
  fs.mkdirSync(dest, { recursive: true });
  const weeks = (await list('')).filter((e) => e.id === null && /^week-/.test(e.name)).map((e) => e.name).sort();
  let got = 0;
  let skipped = 0;
  const seen = [];
  for (const week of weeks) {
    fs.mkdirSync(path.join(dest, week), { recursive: true });
    for (const f of (await list(week)).filter((e) => e.id !== null)) {
      const local = path.join(dest, week, f.name);
      seen.push(`${week}/${f.name}`);
      const size = Number(f.metadata?.size);
      if (fs.existsSync(local) && (!Number.isFinite(size) || fs.statSync(local).size === size)) {
        skipped += 1;
        continue;
      }
      const buf = await download(`${week}/${f.name}`);
      fs.writeFileSync(`${local}.tmp`, buf);
      fs.renameSync(`${local}.tmp`, local);
      got += 1;
      console.log(`downloaded ${week}/${f.name} (${(buf.length / 1048576).toFixed(1)} MiB)`);
    }
  }
  console.log(`done: ${got} new file(s), ${skipped} already here, in ${dest}`);
  // Every chunk listed above is now on this laptop: let the VPS prune up to the newest one
  const through = newestChunkMs(seen);
  if (through !== null) {
    const marker = { pulledThroughMs: through, pulledThrough: new Date(through).toISOString(), atMs: Date.now(), host: os.hostname() };
    await upload(LAPTOP_MARKER, Buffer.from(JSON.stringify(marker, null, 2)));
    console.log(`told the VPS: laptop has everything through ${marker.pulledThrough}`);
  }
}

main().catch((err) => {
  console.error('PULL FAILED:', err?.message || err);
  process.exit(1);
});
