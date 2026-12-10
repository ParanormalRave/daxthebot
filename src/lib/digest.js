// Numbers-only digest for the owner, 3 times a day (08:00, 14:00, 20:00 Lagos by default).
// Reads the status files the scanner, recorder, wallet recorder and watcher already write. Read-only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readScannerStatus, readTradeStats } from './scannerStatus.js';

const STATUS_FILE = process.env.SCANNER_STATUS_FILE ?? '/home/scanner/dax-scanner/data/paper-scanner/status.txt';
const SCANNER_DIR = path.dirname(STATUS_FILE);
const RECORDER_DIR = path.join(SCANNER_DIR, '..', 'recorder');
const HOURS = (process.env.DIGEST_HOURS || '8,14,20').split(',').map(Number);
const TZ = process.env.BOT_TZ || 'Africa/Lagos';
const STALE_MIN = 10;

function readKeyValues(file) {
  try {
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  } catch {
    return null;
  }
}

const minsSince = (ms) => (Number.isFinite(ms) ? Math.round((Date.now() - ms) / 60000) : null);
const ageText = (min) => (min === null ? 'unknown' : `${min} min ago${min > STALE_MIN ? ' ⚠️' : ''}`);
const pct1 = (x) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : '?');

function newestWriteMin(files) {
  const times = files.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } }).filter(Boolean);
  return times.length ? minsSince(Math.max(...times)) : null;
}

function scannerLines() {
  const s = readScannerStatus();
  if (!s) return ['Scanner: no status file ⚠️'];
  const state = s.status === 'RUN COMPLETE' ? 'finished' : s.ageMin !== null && s.ageMin > STALE_MIN ? `STALE, ${Math.round(s.ageMin)} min ⚠️` : 'running';
  const lines = [`Scanner ${s.version ?? ''}: ${state} · equity $${s.equityUsd ?? '?'} · open ${s.openPositions ?? '?'}`];
  const t = readTradeStats();
  if (t && t.closed > 0) {
    const pf = t.profitFactor === null ? 'n/a' : t.profitFactor.toFixed(2);
    const pnl = `${t.totalPnlUsd >= 0 ? '+' : '-'}$${Math.abs(t.totalPnlUsd).toFixed(2)}`;
    lines.push(`Trades ${t.closed} · win ${pct1(t.winRatePct)} · PF ${pf} · rugs ${pct1((100 * t.rugs) / t.closed)} · ${pnl}`);
  } else lines.push('Trades: none closed yet');
  return lines;
}

function otherLines() {
  const db = path.join(RECORDER_DIR, 'recorder.db');
  const lines = [`Recorder: last write ${ageText(newestWriteMin([db, `${db}-wal`]))}`];
  const w = readKeyValues(path.join(RECORDER_DIR, 'wallets-status.txt'));
  lines.push(w
    ? `Wallet recorder: ${w.coinsRecorded ?? '?'} coins this run · queue ${w.queue ?? '?'} · errors ${w.errors ?? '?'} · ${ageText(minsSince(Date.parse(w.generatedAt)))}`
    : 'Wallet recorder: no status file');
  const wa = readKeyValues(path.join(SCANNER_DIR, 'watcher-status.txt'));
  lines.push(wa
    ? `Watcher: websocket ${wa.websocket ?? '?'} · watching ${wa.watchingPositions ?? '?'} · signals ${wa.signals ?? '?'} · ${ageText(minsSince(Date.parse(wa.generatedAt)))}`
    : 'Watcher: no status file');
  let disk = '?';
  try { const d = fs.statfsSync('/'); disk = `${Math.round(100 * (1 - d.bavail / d.blocks))}%`; } catch { /* not available */ }
  const ram = Math.round(100 * (1 - os.freemem() / os.totalmem()));
  lines.push(`Box: disk ${disk} · RAM ${ram}% · load ${os.loadavg()[0].toFixed(2)}`);
  return lines;
}

function lagosParts(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), hhmm: `${p.hour}:${p.minute}` };
}

export function buildDigest(date = new Date()) {
  return [`📋 Dax digest · ${lagosParts(date).hhmm} Lagos`, '', ...scannerLines(), '', ...otherLines()].join('\n');
}

// Checks every 30 s; sends once when the Lagos clock reaches one of HOURS at minute 0. Returns a stop function.
export function startDigest(send, options = {}) {
  if (options.enabled === false) return () => {};
  let lastSlot = null;
  const tick = async () => {
    try {
      const now = lagosParts();
      const slot = `${now.day} ${now.hour}`;
      if (now.minute !== 0 || !HOURS.includes(now.hour) || slot === lastSlot) return;
      lastSlot = slot;
      await send(buildDigest());
    } catch (err) {
      console.error('digest failed:', err.message);
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
