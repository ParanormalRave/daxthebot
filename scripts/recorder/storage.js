// Tiny Supabase Storage client (REST) for recorder backups. Reads SUPABASE_URL and
// SUPABASE_SECRET_KEY from the environment (.env). The secret key never leaves this process.
export const BUCKET = process.env.RECORDER_BACKUP_BUCKET || 'recorder-backups';

function settings() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url.startsWith('https://')) throw new Error('SUPABASE_URL is missing or not https:// (check .env)');
  if (!key) throw new Error('SUPABASE_SECRET_KEY is missing (check .env)');
  return { url, key };
}

// New sb_secret_ keys go in the apikey header; older JWT-style keys also need Authorization.
function headers(key, extra = {}) {
  const h = { apikey: key, ...extra };
  if (!key.startsWith('sb_')) h.Authorization = `Bearer ${key}`;
  return h;
}

async function call(method, path, { body, json, extraHeaders } = {}) {
  const { url, key } = settings();
  const init = { method, headers: headers(key, extraHeaders) };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
  }
  const res = await fetch(`${url}/storage/v1/${path}`, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase Storage ${method} ${path.split('?')[0]} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res;
}

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

export async function upload(objectPath, buffer) {
  await call('POST', `object/${BUCKET}/${enc(objectPath)}`, {
    body: buffer,
    extraHeaders: { 'Content-Type': 'application/octet-stream', 'x-upsert': 'true' },
  });
}

// List one level under a prefix. Folders come back with id === null.
export async function list(prefix = '') {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await call('POST', `object/list/${BUCKET}`, {
      json: { prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } },
    });
    const page = await res.json();
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}

export async function download(objectPath) {
  const res = await call('GET', `object/${BUCKET}/${enc(objectPath)}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function remove(objectPaths) {
  if (objectPaths.length === 0) return;
  await call('DELETE', `object/${BUCKET}`, { json: { prefixes: objectPaths } });
}

// ISO week folder name, e.g. week-2026-W49 (weeks start on Monday)
export function weekFolder(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;                       // Monday = 0
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = 1 + Math.floor((thursday - yearStart) / (7 * 86400_000));
  return `week-${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
