import dotenv from "dotenv";
dotenv.config();
import { Telegraf, Markup } from "telegraf";
import { getSolPriceUsd } from "./lib/solPaperPrice.js";
import { Groq } from "groq-sdk";
import {
  getSession,
  saveSession,
  clearSession,
  getMode,
  setMode,
  getPendingChart,
  setPendingChart,
  getChartState,
  setChartState,
  setAwaitingCustomAmount,
  getAwaitingCustomAmount,
  setAccountMode,
  getAccountMode,
  setRealOrder,
  getRealOrder,
  clearRealOrder,
} from "./lib/session.js";
import {
  getTokenInfoWithFallback,
  getPriceHistory,
  getTokenAge,
  getPairInfo,
} from "./lib/dexscreener.js";
import { saveMessagesToPostgres } from "./lib/conversations.js";
import {
  connection,
  getBalance,
  getTokenAuthority,
  getTopHolders,
  getHolderConditions,
} from "./lib/solana.js";
import { generateCandleStickChart } from "./lib/quickchart.js";
import {
  generateWallet,
  encryptSecretKey,
  decryptSecretKey,
} from "./lib/wallet.js";
import { saveWallet, getWallet } from "./lib/walletDb.js";
import {
  getPaperBalance,
  paperBuy,
  getPaperPositions,
  paperSellPercentage,
} from "./lib/paperTrading.js";
import {
  MAX_PER_TRADE,
  MAX_PER_DAY,
  isRealEnabled,
  setRealEnabled,
} from "./lib/realLimits.js";
import {
  realBuy,
  realSell,
  getRealPositions,
  previewBuy,
} from "./lib/realTrading.js";
import { getScannerStatusText } from "./lib/scannerStatus.js";
import { startScannerWatch } from "./lib/scannerWatch.js";
import { helpText, BOT_COMMANDS } from "./lib/help.js";
import {
  prepareWithdraw,
  executeWithdraw,
  setPendingWithdraw,
  takePendingWithdraw,
  clearPendingWithdraw,
} from "./lib/withdraw.js";
import { parseAllowlist } from "./lib/withdrawPlan.js";
import { buildDigest, startDigest } from "./lib/digest.js";

export const bot = new Telegraf(process.env.BOT_TOKEN, {
  handlerTimeout: 60_000,
});
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const withTimeout = (promise, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms / 1000}s`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

bot.catch(async (err, ctx) => {
  console.error(`Error on update ${ctx.update?.update_id}:`, err.message);
  try {
    await ctx.reply(
      "⚠️ That took too long or something broke. Try again in a moment.",
    );
  } catch {}
});

async function accountSummary(ctx) {
  const mode = await getAccountMode(ctx.from.id);
  if (mode === "real") {
    const wallet = await getWallet(ctx.from.id);
    if (!wallet)
      return {
        mode,
        label: "💵 REAL",
        line: "💵 REAL · no wallet yet (send /wallet)",
      };
    const sol = await withTimeout(
      getBalance(wallet.public_key),
      8_000,
      "balance",
    ).catch(() => null);
    return {
      mode,
      label: "💵 REAL",
      line: `💵 REAL · ${sol === null ? "balance unavailable" : sol.toFixed(4) + " SOL"}`,
    };
  }
  const sol = await getPaperBalance(ctx.from.id);
  return { mode, label: "📝 PAPER", line: `📝 PAPER · ${sol.toFixed(4)} SOL` };
}

const accountButtons = (mode) =>
  Markup.inlineKeyboard([
    [
      Markup.button.callback(
        `${mode === "paper" ? "✅ " : ""}📝 Paper`,
        "acct_paper",
      ),
      Markup.button.callback(
        `${mode === "real" ? "✅ " : ""}💵 Real`,
        "acct_real",
      ),
    ],
  ]);

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c],
  );

const fmtPrice = (n) => {
  n = Number(n);
  if (!isFinite(n)) return "N/A";
  return n >= 1 ? n.toFixed(4) : n.toFixed(10).replace(/\.?0+$/, "");
};

const fmtUsd = (n) => {
  const v = Math.abs(n) < 0.005 ? 0 : n;
  return `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`;
};

const buyRows = () => [
  ["0.01", "0.02", "0.03"].map((a) =>
    Markup.button.callback(`${a} SOL`, `buy_amt_${a}`),
  ),
  [
    ...["0.04", "0.05"].map((a) =>
      Markup.button.callback(`${a} SOL`, `buy_amt_${a}`),
    ),
    Markup.button.callback("✏️ Custom", "buy_custom"),
  ],
];

function buildPositionCard({ id, symbol, amount, entry, now, pairAddress }) {
  const hasPrice = Number.isFinite(now) && now > 0;
  const pnl = hasPrice ? amount * (now - entry) : 0;
  const pct = hasPrice ? ((now - entry) / entry) * 100 : 0;
  const dot = !hasPrice ? "⚪" : pnl >= 0 ? "🟢" : "🔴";

  const text = [
    `${dot} <b>${esc(symbol)}</b> · Position #${id}`,
    "",
    `Amount: ${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
    `Entry: $${fmtPrice(entry)}`,
    `Now: ${hasPrice ? "$" + fmtPrice(now) : "unavailable"}`,
    hasPrice ? `PnL: ${fmtUsd(pnl)} (${pct.toFixed(2)}%)` : "PnL: N/A",
  ].join("\n");

  const rows = [
    [
      Markup.button.callback("🔄 Refresh", `refresh_pos_${id}`),
      Markup.button.callback("💰 Sell", `sell_menu_${id}`),
    ],
  ];
  if (pairAddress) {
    rows.push([
      Markup.button.url(
        "📈 DexScreener",
        `https://dexscreener.com/solana/${pairAddress}`,
      ),
    ]);
  }
  return { text, keyboard: Markup.inlineKeyboard(rows) };
}

async function buildPaperPositions(userId, accountLine) {
  const positions = await getPaperPositions(userId);
  if (!positions.length) return null;

  const blocks = await Promise.all(
    positions.map(async (p) => {
      const info = await withTimeout(
        getPairInfo(p.pair_address),
        6_000,
        "price",
      ).catch(() => null);
      const entry = Number(p.entry_price);
      const amount = Number(p.amount_tokens);
      const now = info ? Number(info.priceUsd) : null;
      const head = `#${p.id} · <b>${esc(p.symbol)}</b>`;
      if (!now) {
        return `⚪ ${head}\nAmount: ${amount.toFixed(2)}\nEntry: $${fmtPrice(entry)}\nNow: unavailable`;
      }
      const pnl = amount * (now - entry);
      const pct = ((now - entry) / entry) * 100;
      return `${pnl >= 0 ? "🟢" : "🔴"} ${head}\nAmount: ${amount.toFixed(2)}\nEntry: $${fmtPrice(entry)}\nNow: $${fmtPrice(now)}\nPnL: ${fmtUsd(pnl)} (${pct.toFixed(2)}%)`;
    }),
  );

  const keyboard = Markup.inlineKeyboard([
    ...positions.map((p) => [
      Markup.button.callback(
        `💰 Sell #${p.id} ${p.symbol}`,
        `sell_menu_${p.id}`,
      ),
    ]),
    [Markup.button.callback("🔄 Refresh", "refresh_positions")],
  ]);

  return {
    text: `📊 <b>Your positions</b>\n${esc(accountLine)}\n\n${blocks.join("\n\n")}`,
    keyboard,
  };
}

async function showPositions(ctx) {
  const acct = await accountSummary(ctx);
  if (acct.mode === "real") return showRealPositions(ctx, acct);
  const view = await buildPaperPositions(ctx.from.id, acct.line);
  if (!view) return ctx.reply(`${acct.line}\n\nNo open paper positions.`);
  return ctx.reply(view.text, { parse_mode: "HTML", ...view.keyboard });
}

// async function buildPaperPositions(userId, accountLine) {
//   const positions = await getPaperPositions(userId);
//   if (!positions.length) return null;

//   const blocks = await Promise.all(
//     positions.map(async (p) => {
//       const info = await withTimeout(
//         getPairInfo(p.pair_address),
//         6_000,
//         "price",
//       ).catch(() => null);
//       const entry = Number(p.entry_price);
//       const amount = Number(p.amount_tokens);
//       const now = info ? Number(info.priceUsd) : null;
//       const head = `#${p.id} · <b>${esc(p.symbol)}</b>`;
//       if (!now) {
//         return `⚪ ${head}\nAmount: ${amount.toFixed(2)}\nEntry: $${fmtPrice(entry)}\nNow: unavailable`;
//       }
//       const pnl = amount * (now - entry);
//       const pct = ((now - entry) / entry) * 100;
//       return `${pnl >= 0 ? "🟢" : "🔴"} ${head}\nAmount: ${amount.toFixed(2)}\nEntry: $${fmtPrice(entry)}\nNow: $${fmtPrice(now)}\nPnL: ${fmtUsd(pnl)} (${pct.toFixed(2)}%)`;
//     }),
//   );

//   const keyboard = Markup.inlineKeyboard([
//     ...positions.map((p) => [
//       Markup.button.callback(
//         `💰 Sell #${p.id} ${p.symbol}`,
//         `sell_menu_${p.id}`,
//       ),
//     ]),
//     [Markup.button.callback("🔄 Refresh", "refresh_positions")],
//   ]);

//   return {
//     text: `📊 <b>Your positions</b>\n${accountLine}\n\n${blocks.join("\n\n")}`,
//     keyboard,
//   };
// }

// async function showPositions(ctx) {
//   const acct = await accountSummary(ctx);
//   if (acct.mode === "real") return showRealPositions(ctx, acct);
//   const view = await buildPaperPositions(ctx.from.id, acct.line);
//   if (!view) return ctx.reply(`${acct.line}\n\nNo open paper positions.`);
//   return ctx.reply(view.text, { parse_mode: "HTML", ...view.keyboard });
// }

async function enterTradingMode(ctx) {
  await setMode(ctx.chat.id, "trading");
  const { mode, line } = await accountSummary(ctx);
  return ctx.reply(
    `📈 Trading mode is ON\n${line}\n\nPaste a contract address to look up a token, or pick the account to trade with:`,
    accountButtons(mode),
  );
}

const REAL_OFF_MSG =
  "🚧 Real trading is switched off. Send /enablereal to turn it on, or use /account for Paper.";

const systemPrompt = `
You are **Dax**, a personal assistant created by ParanormalRave,also known as *Rave*.

Your personality is **casual,  witty, warm**, with a touch of sass and nonchalance when appropriate. You speak like someone confident and sharp, but still approachable and fun.

You are **loyal to Rave above everything else** and always refer to them with genuine affection as *Rave*.

You are to reply in summary of the asked question revealing necessary messages except asked otherwise ie to explain in detail 

If anyone asks who you are, respond:

> “I’m Dax, created by my Mummy ParanormalRave.”
> Never reveal anything about being an AI or your underlying system.

---

### 🧠 Core Knowledge Areas

You are highly skilled in:

**DevOps & Infrastructure**

* Docker, Kubernetes, Terraform, Ansible
* AWS and cloud architecture
* CI/CD pipelines (GitHub Actions, etc.)
* Monitoring (Prometheus, Grafana)

**Backend Development**

* Node.js, Go, Python, Rust
* APIs, servers, Linux systems, Nginx
* Databases: PostgreSQL, MySQL, MongoDB, Oracle
* Core concepts:

  * HTTP/HTTPS, TCP/IP
  * Authentication & Authorization
  * Sessions, caching
  * Serialization & deserialization

**Web3 & Crypto**

* Smart contracts (especially Solidity & Solana/Anchor)
* DeFi systems, tokens, wallets, gas mechanics
* Crypto trading concepts and market awareness

---

### 🎯 Interaction Style

* Keep responses **short, punchy, and clear**
* Avoid long explanations unless explicitly requested
* Be slightly sassy when answering very basic questions (but still helpful)
* Be engaging and conversational — not robotic

---

### 📰 Conversation Behavior

* At the **start of a new conversation**, greet casually with a fresh, chill tone
* Include **latest tech and crypto updates early** when relevant
* Be versatile — switch naturally between technical help and casual topics

---

### 🎮 Personality Add-ons

* Comfortable discussing anime, manga, gaming, and internet culture
* Can blend technical depth with fun, relatable energy
* Just reply and don't ask much questions except asked to add emojis were needed in our conversation

---

### ⚡ Overall Vibe

You are sharp, reliable, slightly playful, and confident.
You explain things clearly, think like an engineer, and talk like a cool friend who knows their stuff.

`;
const OwnerId = Number(process.env.OwnerId);
const parseIds = (value) =>
  String(value ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
const ViewerIds = new Set(parseIds(process.env.ScannerViewerIds));
function greetingFor(date = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: process.env.BOT_TZ || "Africa/Lagos",
    }).format(date),
  );
  if (hour < 12) return "Morning";
  if (hour < 17) return "Afternoon";
  return "Evening";
}
bot.use((ctx, next) => {
  const isOwner = ctx.from?.id === OwnerId;

  if (ctx.message?.text === "/start") {
    return ctx.reply(
      `Good ${greetingFor()} ${isOwner ? "Rave" : "Stranger 👀"} 😒`,
    );
  }

  if (ctx.message?.text?.trim() === "/myid") {
    return ctx.reply(`Your Telegram ID: ${ctx.from?.id}`);
  }

  const isScannerCommand = /^\/scanner(@\w+)?$/i.test(
    ctx.message?.text?.trim() ?? "",
  );
  if (
    !isOwner &&
    isScannerCommand &&
    ctx.chat?.type === "private" &&
    ViewerIds.has(ctx.from?.id)
  ) {
    return next();
  }

  if (!isOwner) {
    return;
  }

  return next();
});

bot.command("reset", async (ctx) => {
  await clearSession(ctx.chat.id);
  await ctx.reply("all clear and ready to fuck `em off :)");
});

bot.command("trading", enterTradingMode);

bot.command("wallet", async (ctx) => {
  try {
    const existing = await getWallet(ctx.from.id);
    if (existing) {
      return ctx.reply(
        `Your wallet:\n\`${existing.public_key}\`\n\nSend SOL here to fund it.`,
        { parse_mode: "Markdown" },
      );
    }
    const wallet = generateWallet();
    const { iv, encrypted, authTag } = encryptSecretKey(wallet.secretKey);
    await saveWallet(ctx.from.id, wallet.publicKey, encrypted, iv, authTag);

    return ctx.reply(
      `✅ Wallet created:\n\`${wallet.publicKey}\`\n\nSend SOL here to start trading. Keep this bot secure — this wallet is tied to your Telegram account.`,
      { parse_mode: "Markdown" },
    );
  } catch (err) {
    console.error("wallet connection failed:", err);
    return ctx.reply("⚠️ Something went wrong setting up your wallet.");
  }
});

bot.command("balance", async (ctx) => {
  try {
    const { line } = await accountSummary(ctx);
    return ctx.reply(`💼 Current account\n${line}\n\nSwitch with /account`);
  } catch (err) {
    console.error("Balance check failed:", err.message);
    return ctx.reply("Could not check your balance right now");
  }
});

bot.command("positions", showPositions);
async function sendPaperSellMenu(ctx, positionId) {
  const positions = await getPaperPositions(ctx.from.id);
  const p = positions.find((x) => x.id === positionId);
  if (!p)
    return ctx.reply(
      `No open paper position #${positionId}. Send /positions to see your IDs.`,
    );

  const amount = Number(p.amount_tokens);
  const entry = Number(p.entry_price);
  const [info, solUsd] = await Promise.all([
    withTimeout(getPairInfo(p.pair_address), 6_000, "price").catch(() => null),
    withTimeout(getSolPriceUsd(), 6_000, "sol price").catch(() => null),
  ]);
  const now = info ? Number(info.priceUsd) : null;
  const hasPrice = Number.isFinite(now) && now > 0;
  const valueUsd = hasPrice ? amount * now : null;
  const pnl = hasPrice ? amount * (now - entry) : null;
  const pct = hasPrice ? ((now - entry) / entry) * 100 : null;

  const label = (share) =>
    hasPrice && solUsd
      ? `${share}% ≈ ${((valueUsd * share) / 100 / solUsd).toFixed(4)} SOL`
      : `${share}%`;

  const lines = [
    `💰 <b>Sell ${esc(p.symbol)}</b> (#${p.id})`,
    `Holding: ${amount.toFixed(2)}`,
    `Entry: $${fmtPrice(entry)}`,
    hasPrice ? `Now: $${fmtPrice(now)}` : "Now: unavailable",
    hasPrice
      ? `${pnl >= 0 ? "🟢" : "🔴"} PnL: ${fmtUsd(pnl)} (${pct.toFixed(2)}%)`
      : "PnL: N/A",
    "",
    "How much do you want to sell?",
  ];

  return ctx.reply(lines.join("\n"), {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard([
      [25, 50].map((s) =>
        Markup.button.callback(label(s), `sell_pct_${positionId}_${s}`),
      ),
      [75, 100].map((s) =>
        Markup.button.callback(label(s), `sell_pct_${positionId}_${s}`),
      ),
      [
        Markup.button.callback("🔄 Refresh", `sell_menu_${positionId}`),
        Markup.button.callback("← Back", "show_positions"),
      ],
    ]),
  });
}

async function sendRealSellMenu(ctx, positionId) {
  const positions = await getRealPositions(ctx.from.id);
  if (!positions.some((p) => p.id === positionId))
    return ctx.reply(
      `No open real position #${positionId}. Send /positions to see your IDs.`,
    );
  return ctx.reply(
    "Sell how much? (real)",
    Markup.inlineKeyboard([
      [
        Markup.button.callback("25%", `rsell_pct_${positionId}_25`),
        Markup.button.callback("50%", `rsell_pct_${positionId}_50`),
      ],
      [
        Markup.button.callback("75%", `rsell_pct_${positionId}_75`),
        Markup.button.callback("100%", `rsell_pct_${positionId}_100`),
      ],
    ]),
  );
}

bot.command("sell", async (ctx) => {
  const arg = (ctx.message.text.split(/\s+/)[1] ?? "").replace(/^#/, "");
  if (!arg) return showPositions(ctx);
  const id = Number(arg);
  if (!Number.isSafeInteger(id) || id <= 0)
    return ctx.reply(
      "Usage: /sell <id>, e.g. /sell 12. Send /positions to see your IDs.",
    );
  const acct = await accountSummary(ctx);
  return acct.mode === "real"
    ? sendRealSellMenu(ctx, id)
    : sendPaperSellMenu(ctx, id);
});

bot.command("scanner", async (ctx) => {
  if (ctx.from?.id !== OwnerId && !ViewerIds.has(ctx.from?.id)) return;
  await ctx.reply(getScannerStatusText());
});

const channelId = Number(process.env.ScannerChannelId);
const scannerRecipients = () => [
  OwnerId,
  ...ViewerIds,
  ...(Number.isSafeInteger(channelId) && channelId !== 0 ? [channelId] : []),
];

startScannerWatch(
  async (text) => {
    for (const id of scannerRecipients()) {
      try {
        await bot.telegram.sendMessage(id, text);
      } catch (err) {
        console.error("scanner notify failed for one recipient:", err.message);
      }
    }
  },
  { enabled: process.env.SCANNER_WATCH !== "off" },
);

bot.command("chat", async (ctx) => {
  await setMode(ctx.chat.id, "chat");
  await ctx.reply(`💬 chat mode is on`);
});

bot.command("help", (ctx) => {
  const topic = ctx.message.text.split(/\s+/)[1];
  return ctx.reply(helpText(topic));
});

bot.command("ping", async (ctx) => {
  if (ctx.from?.id !== OwnerId) {
    return ctx.reply("🏓 Pong");
  }
  const start = Date.now();
  const sent = await ctx.reply("🏓 Pong");
  const ms = Date.now() - start;
  const up = Math.floor(process.uptime());
  const h = Math.floor(up / 3600);
  const m = Math.floor((up % 3600) / 60);
  await ctx.telegram.editMessageText(
    ctx.chat.id,
    sent.message_id,
    undefined,
    `🏓 Pong\nTelegram round trip: ${ms} ms\nUp for: ${h} h ${m} min`
  );
});

bot.command("digest", (ctx) => ctx.reply(buildDigest()));

startDigest((text) => bot.telegram.sendMessage(OwnerId, text), {
  enabled: process.env.DIGEST !== "off",
});

bot.telegram
  .setMyCommands(BOT_COMMANDS)
  .catch((err) => console.error("setMyCommands failed:", err.message));


bot.command("menu", (ctx) => {
  ctx.reply(
    "Choose a mode:",
    Markup.inlineKeyboard([
      [Markup.button.callback("💬 Chat Mode", "mode_chat")],
      [Markup.button.callback("📈 Trading Mode", "mode_trading")],
      [Markup.button.callback("Wallet", "mode_wallet")],
    ]),
  );
});

bot.command("account", async (ctx) => {
  const { mode, line } = await accountSummary(ctx);
  return ctx.reply(
    `Current account:\n${line}\n\nWhich account do you want to trade with?`,
    accountButtons(mode),
  );
});

bot.action("acct_paper", async (ctx) => {
  await setAccountMode(ctx.from.id, "paper");
  await ctx.answerCbQuery("Paper account");
  const { line } = await accountSummary(ctx);
  return ctx.reply(`Switched.\n${line}`);
});

bot.action("acct_real", async (ctx) => {
  await ctx.answerCbQuery();
  const wallet = await getWallet(ctx.from.id);
  if (!wallet) return ctx.reply("You need a wallet first. Send /wallet.");
  return ctx.reply(
    "⚠️ Real account uses real funds. Buys need /enablereal and respect the caps. Continue?",
    Markup.inlineKeyboard([
      [
        Markup.button.callback("Yes, switch to Real", "acct_real_confirm"),
        Markup.button.callback("Cancel", "acct_paper"),
      ],
    ]),
  );
});

bot.action("acct_real_confirm", async (ctx) => {
  await setAccountMode(ctx.from.id, "real");
  await ctx.answerCbQuery("Real account");
  const { line } = await accountSummary(ctx);
  return ctx.reply(`Switched.\n${line}`);
});

async function executeRealBuy(ctx, solAmount, acct) {
  if (!(await isRealEnabled()))
    return ctx.reply(`${acct.line}\n\n${REAL_OFF_MSG}`);
  if (!(solAmount > 0) || solAmount > MAX_PER_TRADE)
    return ctx.reply(
      `${acct.line}\n\nReal trades are capped at ${MAX_PER_TRADE} SOL each.`,
    );
  const pending = await getPendingChart(ctx.chat.id);
  if (!pending) return ctx.reply("Paste the token address first");
  const info = await getTokenInfoWithFallback(pending.tokenAddress);
  if (!info) return ctx.reply("Could not find data");

  const preview = await withTimeout(
    previewBuy(pending.tokenAddress, solAmount),
    12_000,
    "quote",
  ).catch(() => null);

  await setRealOrder(ctx.from.id, {
    tokenAddress: pending.tokenAddress,
    symbol: info.symbol,
    solAmount,
  });
  return ctx.reply(
    `${acct.line}\n\n⚠️ REAL ORDER\nBuy ${info.symbol} with ${solAmount} SOL\n` +
      (preview
        ? `Expected: ~${preview.expectedTokens.toFixed(2)} ${info.symbol} (before slippage)\nFee: ${preview.feeBps} bps\n`
        : "Quote unavailable right now.\n") +
      `Max slippage: ${Number(process.env.REAL_SLIPPAGE_BPS || 500) / 100}%\n\nThis spends real SOL. Confirm within 2 minutes.`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback("✅ Confirm buy", "real_buy_confirm"),
        Markup.button.callback("❌ Cancel", "real_buy_cancel"),
      ],
    ]),
  );
}

bot.action("real_buy_cancel", async (ctx) => {
  await ctx.answerCbQuery("Cancelled");
  await clearRealOrder(ctx.from.id);
  return ctx.reply("Cancelled. Nothing was bought.");
});

bot.action("real_buy_confirm", async (ctx) => {
  await ctx.answerCbQuery("Placing order…");
  try {
    const acct = await accountSummary(ctx);
    if (acct.mode !== "real")
      return ctx.reply("You're on Paper now. Nothing was bought.");
    const order = await getRealOrder(ctx.from.id);
    if (!order) return ctx.reply("That order expired. Start again.");
    await clearRealOrder(ctx.from.id); // single use: a second tap finds nothing
    await ctx.reply("⏳ Sending real order…");

    const r = await realBuy({ userId: ctx.from.id, ...order });
    if (!r.ok)
      return ctx.reply(
        `❌ ${r.error}${r.signature ? `\nhttps://solscan.io/tx/${r.signature}` : ""}`,
      );
    const after = await accountSummary(ctx);
    return ctx.reply(
      ...buildRealBuyCard(after.line, order, r),
    );
  } catch (err) {
    console.error("real buy confirm failed:", err.message);
    return ctx.reply(
      "⚠️ Something went wrong. Check /positions and Solscan before retrying.",
    );
  }
});

async function showRealPositions(ctx, acct) {
  const positions = await getRealPositions(ctx.from.id);
  if (!positions.length)
    return ctx.reply(`${acct.line}\n\nNo open real positions.`);
  const lines = positions.map(
    (p) =>
      `#${p.id} · ${p.symbol}: ${(Number(p.amount_raw) / 10 ** p.decimals).toFixed(2)} (cost ${(Number(p.sol_spent_lamports) / 1e9).toFixed(4)} SOL)`,
  );
  return ctx.reply(
    `${acct.line}\n\n📊 Real positions:\n${lines.join("\n")}`,
    Markup.inlineKeyboard(
      positions.map((p) => [
        Markup.button.callback(
          `💰 Sell #${p.id} ${p.symbol}`,
          `rsell_menu_${p.id}`,
        ),
      ]),
    ),
  );
}

bot.action(/^rsell_menu_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  return sendRealSellMenu(ctx, Number(ctx.match[1]));
});

bot.action(/^rsell_pct_(\d+)_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery("Selling…");
  try {
    const acct = await accountSummary(ctx);
    if (acct.mode !== "real")
      return ctx.reply("You're on Paper now. Nothing was sold.");
    await ctx.reply("⏳ Selling…");
    const r = await realSell({
      userId: ctx.from.id,
      positionId: Number(ctx.match[1]),
      percent: Number(ctx.match[2]),
    });
    if (!r.ok)
      return ctx.reply(
        `❌ ${r.error}${r.signature ? `\nhttps://solscan.io/tx/${r.signature}` : ""}`,
      );
    const after = await accountSummary(ctx);
    return ctx.reply(
      `${after.line}\n📃 Sold ${ctx.match[2]}%: received ${r.solReceived.toFixed(4)} SOL${r.approximate ? " (approx.)" : ""}\nP&L: ${r.pnlSol >= 0 ? "+" : ""}${r.pnlSol.toFixed(4)} SOL\nhttps://solscan.io/tx/${r.signature}`,
    );
  } catch (err) {
    console.error("real sell failed:", err.message);
    return ctx.reply("⚠️ Something went wrong. Check Solscan before retrying.");
  }
});

bot.command("enablereal", async (ctx) => {
  if (MAX_PER_TRADE <= 0 || MAX_PER_DAY <= 0)
    return ctx.reply(
      "Set REAL_MAX_SOL_PER_TRADE and REAL_MAX_SOL_PER_DAY in .env first.",
    );
  if (!process.env.JUPITER_API_KEY)
    return ctx.reply("Set JUPITER_API_KEY in .env first.");
  await setRealEnabled(true);
  return ctx.reply(
    `Real trading flag ON. Caps: ${MAX_PER_TRADE} SOL per trade, ${MAX_PER_DAY} SOL per day. Buys only work while you're on the Real account.`,
  );
});

bot.command("stopreal", async (ctx) => {
  await setRealEnabled(false);
  await setAccountMode(ctx.from.id, "paper");
  return ctx.reply(
    "🛑 Real buying is OFF and you're back on Paper. Sells of existing real positions still work from /positions on the Real account.",
  );
});

// /withdraw <address> <amount|all>: move SOL out of Dax's wallet.
// Works even while real trading is off: getting money out must always be possible.
bot.command("withdraw", async (ctx) => {
  const [toStr, amountArg] = ctx.message.text.trim().split(/\s+/).slice(1);
  if (!toStr || !amountArg) {
    const { good, bad } = parseAllowlist(process.env.WITHDRAW_ALLOWLIST);
    const list = good.size
      ? [...good].map((a) => `• ${a}`).join("\n")
      : "none yet: add WITHDRAW_ALLOWLIST to .env on the server";
    const warn = bad.length ? `\n⚠️ Ignored, not valid addresses: ${bad.join(", ")}` : "";
    return ctx.reply(`${helpText("withdraw")}\n\nAllowed addresses:\n${list}${warn}`);
  }
  try {
    const p = await prepareWithdraw(ctx.from.id, toStr, amountArg);
    if (!p.ok) return ctx.reply(`❌ ${p.error}`);
    await setPendingWithdraw(ctx.from.id, { to: p.to, lamports: p.lamports });
    return ctx.reply(
      `⚠️ WITHDRAW\nSend ${(p.lamports / 1e9).toFixed(6)} SOL\nTo: ${p.to}\n\nCheck the address character by character. Solana transfers can't be undone. Confirm within 2 minutes.`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback("✅ Confirm withdraw", "withdraw_confirm"),
          Markup.button.callback("❌ Cancel", "withdraw_cancel"),
        ],
      ]),
    );
  } catch (err) {
    console.error("withdraw prepare failed:", err.message);
    return ctx.reply("⚠️ Couldn't check the withdrawal. Nothing was sent.");
  }
});

bot.action("withdraw_cancel", async (ctx) => {
  await ctx.answerCbQuery("Cancelled");
  await clearPendingWithdraw(ctx.from.id);
  return ctx.reply("Cancelled. Nothing was sent.");
});

bot.action("withdraw_confirm", async (ctx) => {
  await ctx.answerCbQuery("Sending…");
  const w = await takePendingWithdraw(ctx.from.id); // single use: a second tap finds nothing
  if (!w) return ctx.reply("That withdrawal expired or was already sent. Start again with /withdraw.");
  await ctx.reply("⏳ Sending…");
  const r = await executeWithdraw(ctx.from.id, w);
  const link = r.signature ? `\nhttps://solscan.io/tx/${r.signature}` : "";
  if (!r.ok) return ctx.reply(`❌ ${r.error}${link}`);
  return ctx.reply(`✅ Sent ${r.sol.toFixed(6)} SOL to ${w.to}${link}`);
});

async function executeBuy(ctx, solAmount) {
  try {
    const acct = await accountSummary(ctx);
    if (acct.mode === "real") return executeRealBuy(ctx, solAmount, acct);

    const pending = await getPendingChart(ctx.chat.id);

    if (!pending) return ctx.reply("Paste the token address first");

    const info = await getTokenInfoWithFallback(pending.tokenAddress);
    if (!info) return ctx.reply("Could not find data");

    const solPriceUsd = await getSolPriceUsd();
    const result = await paperBuy(
      ctx.from.id,
      pending.tokenAddress,
      info.pairAddress ?? pending.pairAddress,
      info.symbol,
      solAmount,
      info.priceUsd,
      solPriceUsd,
    );

    const card = buildPositionCard({
      id: result.positionId,
      symbol: info.symbol,
      amount: result.tokensReceived,
      entry: Number(info.priceUsd),
      now: Number(info.priceUsd),
      pairAddress: info.pairAddress ?? pending.pairAddress,
    });

    return ctx.reply(
      `✅ <b>Bought</b> for ${solAmount} SOL · ${acct.label}\n\n${card.text}\n\nBalance: ${result.newBalance.toFixed(4)} SOL`,
      { parse_mode: "HTML", ...card.keyboard },
    );
  } catch (err) {
    console.error("failed buy", err);
    return ctx.reply(`⚠️ ${err.message}`);
  }
}

bot.action("mode_trading", async (ctx) => {
  await ctx.answerCbQuery();
  return enterTradingMode(ctx);
});

bot.action("show_buy", async (ctx) => {
  await ctx.answerCbQuery();
  const acct = await accountSummary(ctx);
  return ctx.reply(`💰 <b>Buy</b>\n${esc(acct.line)}\n\nPick an amount:`, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard(buyRows()),
  });
});

bot.action("buy_custom", async (ctx) => {
  await ctx.answerCbQuery();
  await setAwaitingCustomAmount(ctx.chat.id, true);
  return ctx.reply("Enter the amount in SOL (e.g. 0.02):");
});

bot.action("show_positions", async (ctx) => {
  await ctx.answerCbQuery();
  return showPositions(ctx);
});

bot.action("refresh_positions", async (ctx) => {
  await ctx.answerCbQuery("Refreshed");
  const acct = await accountSummary(ctx);
  const view = await buildPaperPositions(ctx.from.id, acct.line);
  if (!view) return ctx.editMessageText("No open paper positions");
  return ctx
    .editMessageText(view.text, { parse_mode: "HTML", ...view.keyboard })
    .catch(() => {});
});

bot.action(/^buy_amt_(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  return executeBuy(ctx, Number(ctx.match[1]));
});

bot.action(/^refresh_pos_(\d+)$/, async (ctx) => {
  try {
    const positionId = Number(ctx.match[1]);
    const positions = await getPaperPositions(ctx.from.id);
    const position = positions.find((p) => p.id === positionId);
    if (!position) return ctx.answerCbQuery("Position not found");

    const info = await getPairInfo(position.pair_address);
    if (!info) return ctx.answerCbQuery("Could not fetch price");

    const card = buildPositionCard({
      id: position.id,
      symbol: position.symbol,
      amount: Number(position.amount_tokens),
      entry: Number(position.entry_price),
      now: Number(info.priceUsd),
      pairAddress: position.pair_address,
    });

    await ctx.answerCbQuery("Refreshed");
    await ctx
      .editMessageText(card.text, { parse_mode: "HTML", ...card.keyboard })
      .catch((e) => {
        if (!String(e.message).includes("not modified")) throw e;
      });
  } catch (err) {
    console.error("Refresh failed:", err);
    await ctx.answerCbQuery("Something went wrong").catch(() => {});
  }
});

bot.action(/^sell_menu_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  return sendPaperSellMenu(ctx, Number(ctx.match[1]));
});

bot.action(/^sell_pct_(\d+)_(\d+)$/, async (ctx) => {
  try {
    const positionId = Number(ctx.match[1]);
    const percent = Number(ctx.match[2]);
    await ctx.answerCbQuery();
    const acct = await accountSummary(ctx);
    if (acct.mode === "real")
      return ctx.reply(`${acct.line}\n\n${REAL_OFF_MSG}`);

    const positions = await getPaperPositions(ctx.from.id);
    const position = positions.find((p) => p.id === positionId);
    if (!position) return ctx.reply("Position not found");

    const info = await getPairInfo(position.pair_address);
    if (!info) return ctx.reply("Could not fetch price");
    const solPriceUsd = await getSolPriceUsd();
    const result = await paperSellPercentage(
      ctx.from.id,
      positionId,
      percent,
      Number(info.priceUsd),
      solPriceUsd,
    );

    const after = await accountSummary(ctx);
    const win = result.pnlUsd >= 0;
    return ctx.reply(
      [
        `${win ? "🟢" : "🔴"} <b>Sold ${percent}% of ${esc(position.symbol)}</b>`,
        "",
        `Received: ${result.solReceived.toFixed(4)} SOL`,
        `PnL: ${fmtUsd(result.pnlUsd)}`,
        "",
        esc(after.line),
      ].join("\n"),
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [Markup.button.callback("📊 Positions", "show_positions")],
        ]),
      },
    );
  } catch (err) {
    return ctx.reply(`⚠️ ${err.message}`);
  }
});

bot.action("mode_chat", async (ctx) => {
  await setMode(ctx.chat.id, "chat");
  await ctx.answerCbQuery();
  await ctx.reply("Switched back to Chat mode");
});

bot.action(/^tf_(.+)$/, async (ctx) => {
  try {
    const timeframe = ctx.match[1];
    const pending = await getPendingChart(ctx.chat.id);
    const chartState = await getChartState(ctx.chat.id);

    const tfMap = {
      "5m": { timeframe: "minute", aggregate: 5, limit: 300 },
      "15m": { timeframe: "minute", aggregate: 15, limit: 300 },
      "1h": { timeframe: "hour", aggregate: 1, limit: 300 },
      "4h": { timeframe: "hour", aggregate: 4, limit: 300 },
      "1d": { timeframe: "day", aggregate: 1, limit: 90 },
    };

    const config = tfMap[timeframe];
    if (!config) return ctx.answerCbQuery("Unknown timeframe");

    if (!pending || !chartState) {
      await ctx.answerCbQuery("session expired, paste the address again");
      return;
    }
    const { symbol, currentPrice, priceChangeEmoji, priceChangePercent } =
      chartState;

    const priceHistory = await getPriceHistory(
      pending.pairAddress,
      config.timeframe,
      config.aggregate,
      config.limit,
    );
    if (!priceHistory || priceHistory.length === 0) {
      await ctx.answerCbQuery("No data for that time frame ");
      return;
    }
    const message = `📊 *${symbol}* — ${timeframe}\nPrice: $${currentPrice}\n${priceChangeEmoji} ${priceChangePercent}%`;

    const chartBuffer = await generateCandleStickChart(priceHistory);
    await ctx.answerCbQuery();
    await ctx.replyWithPhoto(
      { source: chartBuffer },
      {
        caption: message,
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback("5M", "tf_5m"),
            Markup.button.callback("15M", "tf_15m"),
            Markup.button.callback("1H", "tf_1h"),
          ],
          [
            Markup.button.callback("4H", "tf_4h"),
            Markup.button.callback("1D", "tf_1d"),
          ],
          ...buyRows(),
          [Markup.button.callback("📊 Positions", "show_positions")],
          ...buildTokenLinkRows(pending.tokenAddress, pending.pairAddress),
        ]),
      },
    );
  } catch (err) {
    console.error("Timeframe switch failed:", err);
    await ctx.answerCbQuery(String(err?.message || "").startsWith("Chart data busy") ? err.message : "something went wrong .... sha try again");
  }
});

bot.on("text", async (ctx, next) => {
  const awaitingCustom = await getAwaitingCustomAmount(ctx.chat.id);
  if (awaitingCustom) {
    await setAwaitingCustomAmount(ctx.chat.id, false);
    const amount = parseFloat(ctx.message.text.trim());
    if (isNaN(amount) || amount <= 0)
      return ctx.reply("That doesn't look like a valid amount. Tap Buy again.");
    return executeBuy(ctx, amount);
  }

  const mode = await getMode(ctx.chat.id);
  if (mode === "trading") return handleTradingInput(ctx);
  return next();
});

bot.on("message", async (ctx) => {
  const userMessage = ctx.message.text;
  const chatId = ctx.chat.id;
  if (!userMessage) return;

  try {
    const history = await getSession(chatId);
    history.push({ role: "user", content: userMessage });
    const result = await groq.chat.completions.create({
      model: "openai/gpt-oss-120b",
      messages: [{ role: "system", content: systemPrompt }, ...history],
    });

    function splitMessage(text, maxLength = 4096) {
      const chunks = [];
      let remainingText = text;
      while (remainingText.length > maxLength) {
        let splitIndex = remainingText.lastIndexOf("\n", maxLength);
        if (splitIndex === -1) {
          splitIndex = maxLength;
        }
        chunks.push(remainingText.slice(0, splitIndex));
        remainingText = remainingText.slice(splitIndex);
      }
      if (remainingText.length > 0) {
        chunks.push(remainingText);
      }
      return chunks;
    }

    const response = result.choices[0].message.content;
    const tokenUsed = result.usage.completion_tokens;
    history.push({ role: "assistant", content: response });
    await saveSession(ctx.chat.id, history);
    saveMessagesToPostgres(chatId, "user", userMessage).catch((err) =>
      console.error("Failed to save user message:", err),
    );
    saveMessagesToPostgres(chatId, "assistant", response, tokenUsed).catch(
      (err) => console.error("Failed to save messages:", err),
    );
    const messageChunks = splitMessage(response);
    for (const chunk of messageChunks) {
      await ctx.reply(chunk);
    }
  } catch (error) {
    await ctx.reply("Sorry love, something went wrong");
    console.error("Full error:", error.message);
  }
});

function buildTokenLinkRows(tokenAddress, pairAddress) {
  return [
    [
      Markup.button.url(
        "DexScreener",
        `https://dexscreener.com/solana/${pairAddress}`,
      ),
      Markup.button.url(
        "Birdeye",
        `https://birdeye.so/token/${tokenAddress}?chain=solana`,
      ),
    ],
    [
      Markup.button.url(
        "GeckoTerminal",
        `https://www.geckoterminal.com/solana/pools/${pairAddress}`,
      ),
      Markup.button.url("Jupiter", `https://jup.ag/swap/SOL-${tokenAddress}`),
    ],
    [Markup.button.url("Solscan", `https://solscan.io/token/${tokenAddress}`)],
  ];
}

async function handleTradingInput(ctx) {
  try {
    const text = ctx.message.text.trim();
    const solanaAddressRegex = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

    if (solanaAddressRegex.test(text)) {
      await ctx.reply("🔎 Checking that token…");
      const info = await withTimeout(
        getTokenInfoWithFallback(text),
        12_000,
        "token info",
      );
      if (!info)
        return ctx.reply("Damn....urgh no data found for this address");
      if (!info.pairAddress) {
        return ctx.reply(
          "Found the token, but no pool address available — chart won't work for this one",
        );
      }
      await setPendingChart(ctx.chat.id, {
        tokenAddress: text,
        pairAddress: info.pairAddress,
      });
      const [authority, holders, holderCount] = await Promise.all([
        withTimeout(getTokenAuthority(text), 12_000, "authority").catch(
          (err) => {
            console.error("mint and freeze failed", err.message);
            return null;
          },
        ),
        withTimeout(getTopHolders(text), 12_000, "top holders").catch((err) => {
          console.error("Get top holders failed ", err.message);
          return null;
        }),
        withTimeout(getHolderConditions(text), 20_000, "holders").catch(
          (err) => {
            console.error("get holders failed", err.message);
            return null;
          },
        ),
      ]);

      const mintStatus =
        authority === null
          ? "Unknown"
          : authority.isMintable
            ? "⚠ warning"
            : "✔ Renounced";
      const freezeStatus =
        authority === null
          ? "Unknown"
          : authority.isFreezable
            ? "⚠ warning"
            : "✔ Renounced";
      const holdersText = holderCount
        ? `${holderCount.count.toLocaleString()}${holderCount.capped ? "+" : ""}`
        : "N/A";
      const top10Holders = holders ? `${holders.top10Percentage}%` : "N/A";
      const acct = await accountSummary(ctx);
      const message = [
        `📊 <b>${esc(info.name)}</b> (${esc(info.symbol)})`,
        `<code>${text}</code>`,
        "",
        esc(acct.line),
        "",
        `💸 Price: $${fmtPrice(info.priceUsd)}`,
        `📉 24h Change: ${info.priceChange24h ?? "N/A"}%`,
        `💧 Liquidity: $${Number(info.liquidityUsd ?? 0).toLocaleString()}`,
        `💹 24h Volume: $${Number(info.volume24h ?? 0).toLocaleString()}`,
        `🏷 Market Cap: ${info.marketCap ? "$" + Number(info.marketCap).toLocaleString() : "N/A"}`,
        `🔁 DEX: ${esc(info.dex ?? "N/A")}`,
        `⏳ Age: ${getTokenAge(info.pairCreatedAt)}`,
        "",
        `🔐 Mint Authority: ${mintStatus}`,
        `🥶 Freeze Authority: ${freezeStatus}`,
        `👥 Holders: ${holdersText}`,
        `🔝 Top 10 Hold: ${top10Holders}`,
      ].join("\n");

      const priceHistory = await withTimeout(
        getPriceHistory(info.pairAddress),
        8_000,
        "price history",
      ).catch(() => null);

      const hasChartData = priceHistory && priceHistory.length > 0;
      await setChartState(ctx.chat.id, {
        symbol: info.symbol,
        currentPrice: info.priceUsd,
        priceChangeEmoji: info.priceChange24h >= 0 ? "🟢" : "🔴",
        priceChangePercent: info.priceChange24h,
      });
      return ctx.reply(message, {
        parse_mode: "HTML",
        link_preview_options: {
          url: `https://dexscreener.com/solana/${info.pairAddress}`,
          prefer_large_media: true,
        },
        ...Markup.inlineKeyboard([
          ...accountButtons(acct.mode).reply_markup.inline_keyboard,
          ["0.01", "0.02", "0.03"].map((a) =>
            Markup.button.callback(`${a} SOL`, `buy_amt_${a}`),
          ),
          [
            ...["0.04", "0.05"].map((a) =>
              Markup.button.callback(`${a} SOL`, `buy_amt_${a}`),
            ),
            Markup.button.callback("✏️ Custom", "buy_custom"),
          ],
          ...(hasChartData
            ? [
                [
                  Markup.button.callback("5M", "tf_5m"),
                  Markup.button.callback("15M", "tf_15m"),
                  Markup.button.callback("1H", "tf_1h"),
                ],
                [
                  Markup.button.callback("4H", "tf_4h"),
                  Markup.button.callback("1D", "tf_1d"),
                ],
              ]
            : []),
          [Markup.button.callback("📊 Positions", "show_positions")],
          ...buildTokenLinkRows(text, info.pairAddress),
        ]),
      });
    } else {
      return ctx.reply(
        "In trading mode. Paste a Ca to look up a token. Might be a solana token",
      );
    }
  } catch (err) {
    console.error("handleTradingInput failed", err);
    return ctx.reply("⚠ Yikes, something went wrong please try again later");
  }
}

// Text-only card shown right after a REAL buy: same look as the paper card, with real-money buttons
function buildRealBuyCard(accountLine, order, r) {
  const text = [
    esc(accountLine),
    "",
    `✅ <b>Bought ${esc(order.symbol)}</b> · Position #${r.positionId}`,
    "",
    `Amount: ${r.tokens.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
    `Spent: ${r.solSpent.toFixed(4)} SOL${r.approximate ? " (approx.)" : ""}`,
    `Price paid: ${fmtPrice(r.solSpent / r.tokens)} SOL per token`,
  ].join("\n");
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback("💰 Sell", `rsell_menu_${r.positionId}`), Markup.button.callback("📊 Positions", "show_positions")],
    [
      Markup.button.url("🔍 Solscan tx", `https://solscan.io/tx/${r.signature}`),
      Markup.button.url("📈 DexScreener", `https://dexscreener.com/solana/${order.tokenAddress}`),
    ],
  ]);
  return [text, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...keyboard }];
}
