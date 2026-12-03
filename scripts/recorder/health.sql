.headers on
.mode column
SELECT key, value,
       CASE WHEN key LIKE '%Ms' THEN datetime(value/1000,'unixepoch') END AS utc
FROM meta;
SELECT status, COUNT(*) AS tokens FROM tokens GROUP BY status;
SELECT strftime('%m-%d %H:00', ts_ms/1000, 'unixepoch') AS hour_utc,
       COUNT(*) AS snaps, COUNT(DISTINCT mint) AS tokens,
       ROUND(60.0 * COUNT(DISTINCT mint) / COUNT(*), 1) AS min_between_checks
FROM snapshots GROUP BY 1 ORDER BY 1 DESC LIMIT 12;
SELECT ROUND(100.0 * SUM(found = 0) / COUNT(*), 1) AS pct_not_found,
       ROUND(100.0 * SUM(m5_no_trades) / COUNT(*), 1) AS pct_no_trades
FROM snapshots;
