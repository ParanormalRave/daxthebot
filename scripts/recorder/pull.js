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
import { LAPTOP_MARKER, chunkTimeMs, newestChunkMs } from './retention.js';

const dest = process.argv[2] || path.join(os.homedir(), 'dax-backups');

// Download with a few retries (slow or flaky connections)
async function downloadWithRetry(objectPath, tries = 3) {
  for (let i = 1; ; i += 1) {
    try {
      return await download(objectPath);
    } catch (err) {
      if (i >= tries) throw err;
      console.log(`retrying ${objectPath} (${err?.message || err})`);
      await new Promise((r) => setTimeout(r, 5000 * i));
    }
  }
}

// Tell the VPS how far the laptop's copy is complete, so it can free cloud space
async function sendMarker(throughMs) {
  const marker = { pulledThroughMs: throughMs, pulledThrough: new Date(throughMs).toISOString(), atMs: Date.now(), host: os.hostname() };
  await upload(LAPTOP_MARKER, Buffer.from(JSON.stringify(marker, null, 2)));
  console.log(`told the VPS: laptop has everything through ${marker.pulledThrough}`);
}

async function main() {
  fs.mkdirSync(dest, { recursive: true });
  const weeks = (await list('')).filter((e) => e.id === null && /^week-/.test(e.name)).map((e) => e.name).sort();
  // Every chunk part in time order (names start with a UTC stamp, so name order is time order)
  const files = [];
  for (const week of weeks) {
    fs.mkdirSync(path.join(dest, week), { recursive: true });
    for (const f of (await list(week)).filter((e) => e.id !== null).sort((a, b) => a.name.localeCompare(b.name))) {
      files.push({ week, name: f.name, size: Number(f.metadata?.size) });
    }
  }
  const groupOf = (name) => name.replace(/\.part\d+$/, '');
  let got = 0;
  let skipped = 0;
  let markedMs = null;
  for (let i = 0; i < files.length; i += 1) {
    const { week, name, size } = files[i];
    const local = path.join(dest, week, name);
    if (fs.existsSync(local) && (!Number.isFinite(size) || fs.statSync(local).size === size)) {
      skipped += 1;
    } else {
      const buf = await downloadWithRetry(`${week}/${name}`);
      fs.writeFileSync(`${local}.tmp`, buf);
      fs.renameSync(`${local}.tmp`, local);
      got += 1;
      console.log(`downloaded ${week}/${name} (${(buf.length / 1048576).toFixed(1)} MiB)`);
    }
    // After the last part of each chunk, everything up to here is on the laptop: report it,
    // so even a pull that stops halfway lets the VPS free the cloud space it covers
    const lastPartOfChunk = i + 1 >= files.length || groupOf(files[i + 1].name) !== groupOf(name);
    const t = chunkTimeMs(name);
    if (lastPartOfChunk && t !== null && (markedMs === null || t > markedMs) && (got > 0 || i + 1 >= files.length)) {
      await sendMarker(t);
      markedMs = t;
    }
  }
  console.log(`done: ${got} new file(s), ${skipped} already here, in ${dest}`);
  // Make sure the marker covers everything even if nothing new was downloaded
  const through = newestChunkMs(files.map((f) => f.name));
  if (through !== null && (markedMs === null || through > markedMs)) await sendMarker(through);
}

main().catch((err) => {
  console.error('PULL FAILED:', err?.message || err);
  process.exit(1);
});
