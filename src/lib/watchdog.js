// Watchdog: restarts Dax when Telegram messages are waiting but nobody collects them ("deaf" Dax).
// pm2 brings Dax back after process.exit(1).

const CHECK_EVERY_MS = 60_000;
const STRIKES_TO_RESTART = 3;

export function startWatchdog(bot, ownerId) {
  let strikes = 0;
  setInterval(async () => {
    let pending;
    try {
      const info = await bot.telegram.getWebhookInfo();
      pending = info.pending_update_count;
    } catch (err) {
      console.error("watchdog: check failed:", err.message);
      return;
    }
    if (pending === 0) {
      strikes = 0;
      return;
    }
    strikes += 1;
    console.error(`watchdog: ${pending} message(s) waiting, strike ${strikes}/${STRIKES_TO_RESTART}`);
    if (strikes < STRIKES_TO_RESTART) return;
    setTimeout(() => process.exit(1), 10_000);
    try {
      await bot.telegram.sendMessage(
        ownerId,
        `♻️ Watchdog: ${pending} message(s) stuck for ${STRIKES_TO_RESTART} min. Restarting Dax.`,
      );
    } catch {}
    process.exit(1);
  }, CHECK_EVERY_MS);
  console.log("watchdog: on");
}
