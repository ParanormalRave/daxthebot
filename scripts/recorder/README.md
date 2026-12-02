# R4 recorder

Records every new Solana token, follows the ones with real liquidity (reserve >= $1,500) for up to 48 hours,
and stores snapshots in SQLite at `data/recorder/recorder.db`. Separate from the frozen paper scanner: it reuses
`discovery.js` and `http.js` read-only, with its own HTTP client and rate limits.

| What | How often |
|---|---|
| Discovery (GeckoTerminal new pools + DexScreener profiles) | every minute |
| Checks of a followed token | every 1 min (first 30 min), 2 min (to 3 h), 10 min (to 12 h), 30 min (to 48 h) |
| Stops following | after 48 h, or when dead: no pair 5 checks in a row, liquidity < $300 3 checks in a row, or price <= 5% of first price 3 checks in a row |
| Writes to SQLite | in batches every 30 s |

A missing `priceChange.m5` is stored as `m5_no_trades = 1` (no trades in the last 5 minutes), not as broken data.

## Commands (from the project folder)

    npm run recorder:test      tests with a fake market, no network
    npm run recorder:once      one discovery + one round of checks, then exit
    npm run recorder:status    counts, last write, heartbeat (use for the 24 h gate)
    npm run recorder:backup    one backup run now (systemd runs it every 6 h)
    npm run recorder:pull      LAPTOP: download new backup chunks to ~/dax-backups
    npm run recorder:restore   rebuild one full database from ~/dax-backups

## Backups

Every 6 hours, only the data that is new since the last backup is gzipped and uploaded to the Supabase
Storage bucket `recorder-backups`, into one folder per ISO week (`week-2026-W49/...`). Files are split into
45 MB parts to stay under the free plan's 50 MB limit. Supabase keeps the newest 4 weeks; the laptop copy
keeps everything. Needs `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in `.env`.

## Service

    sudo cp deploy/dax-recorder.service deploy/dax-backup.service deploy/dax-backup.timer /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now dax-recorder dax-backup.timer
    journalctl -u dax-recorder -f
