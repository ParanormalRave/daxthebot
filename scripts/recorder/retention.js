// Cloud retention for recorder backups.
// Supabase's free plan has 1 GB of file storage, so the cloud only keeps the last few days.
// A chunk is deleted from Supabase only when BOTH are true:
//   1. it is older than RECORDER_KEEP_DAYS (default 3), and
//   2. your laptop has already pulled it (pull.js uploads LAPTOP_MARKER after every good pull).
// With no marker, nothing is deleted: the laptop copy is the full history.

export const LAPTOP_MARKER = 'laptop-pulled.json';
export const DAY_MS = 86_400_000;

// Chunk files start with a UTC stamp, with seconds as backup.js writes them
// (20261203T000640Z_s1566839-2548145.db.gz.part00); a stamp without seconds is accepted too.
export function chunkTimeMs(name) {
  const m = String(name).match(/(?:^|\/)(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z_s\d+-\d+\.db\.gz\.part\d+$/);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0);
}

// Newest chunk time among a list of file names (null when none are chunks)
export function newestChunkMs(names) {
  let best = null;
  for (const n of names) {
    const t = chunkTimeMs(n);
    if (t !== null && (best === null || t > best)) best = t;
  }
  return best;
}

// Files that are safe to delete from the cloud
export function selectPrunable(names, pulledThroughMs, nowMs, keepDays) {
  if (!Number.isFinite(pulledThroughMs)) return [];
  const days = Number.isFinite(keepDays) && keepDays >= 0 ? keepDays : 3;
  const cutoff = nowMs - days * DAY_MS;
  return names.filter((n) => {
    const t = chunkTimeMs(n);
    return t !== null && t < cutoff && t <= pulledThroughMs;
  });
}
