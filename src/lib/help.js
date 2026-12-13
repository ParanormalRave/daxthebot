// Help text for Dax: /help shows the list, /help <command> shows the steps for one command.
// Plain text on purpose (no HTML or Markdown), so symbols like <id> need no escaping.

export const HELP = {
  trading: [
    "📈 /trading: look up a token",
    "1. Send /trading. Dax switches to trading mode.",
    "2. Paste a Solana contract address (CA) and send it.",
    "3. Dax replies with a token card: price, liquidity, volume, age, mint and freeze authority, holders.",
    "4. Use the buttons under the card to buy, change the chart timeframe or open DexScreener and Solscan.",
    "Tip: while trading mode is on, every message you send is read as a CA. Send /chat to talk normally again.",
  ],
  buy: [
    "💰 Buying a token",
    "There is no separate buy command: you buy from the token card.",
    "1. Send /trading, then paste the token's CA.",
    "2. Under the card, tap an amount (0.01 to 0.05 SOL), or tap ✏️ Custom and type any amount, e.g. 0.015.",
    "3. Paper account: the buy happens at once and Dax shows your position card with its ID (#12).",
    "4. Real account: Dax shows the order and the expected tokens. Tap ✅ Confirm within 2 minutes, or ❌ Cancel.",
    "Check which account you are on before buying: it is shown on every card. Switch with /account.",
  ],
  positions: [
    "📊 /positions: see what you hold",
    "1. Send /positions.",
    "2. Each position shows its ID (#12), amount, entry price, current price and profit or loss.",
    "3. Tap 💰 Sell under a position to sell it, or 🔄 Refresh to update the prices.",
    "It shows the account you are on now (Paper or Real). Switch with /account to see the other one.",
  ],
  sell: [
    "💸 /sell: sell a position",
    "1. Send /positions and find the position's ID, e.g. #12.",
    "2. Send /sell 12 (the # is optional).",
    "3. Pick how much to sell: 25%, 50%, 75% or 100%.",
    "4. Dax confirms the sale and the profit or loss.",
    "/sell with no ID shows your positions. Real sales also send a Solscan link.",
  ],
  account: [
    "🔁 /account: Paper or Real",
    "1. Send /account. Dax shows the account you are on.",
    "2. Tap Paper (practice money) or Real (your wallet's SOL).",
    "3. Real asks you to confirm, needs a wallet (/wallet) and only buys while real trading is on (/enablereal).",
    "/balance shows the current account's balance.",
  ],
  wallet: [
    "👛 /wallet: your Solana wallet",
    "1. Send /wallet. The first time, Dax creates a wallet and shows its address.",
    "2. Send SOL to that address to fund real trading.",
    "3. Send /wallet again any time to see the address.",
    "The wallet is tied to your Telegram account. Dax never asks for a private key, and nobody needs one to send you SOL.",
  ],
  enablereal: [
    "🟢 /enablereal and 🛑 /stopreal: the real-money switch",
    "1. /enablereal turns real buying on, within the caps set on the server (SOL per trade and per day).",
    "2. /stopreal turns real buying off at once and moves you back to Paper.",
    "Selling real positions still works after /stopreal: switch to Real with /account, then /positions.",
  ],
  withdraw: [
    "📤 /withdraw: move SOL out of Dax's wallet",
    "1. Send /withdraw <address> <amount>, e.g. /withdraw 7xKX…9fQ 0.05",
    "2. Or /withdraw <address> all to empty the wallet (only when no real position is open).",
    "3. Dax shows the amount and the full address. Check it, then tap Confirm within 2 minutes.",
    "Only addresses on the server's allowlist (WITHDRAW_ALLOWLIST) can receive SOL, so a stolen Telegram account can only send money back to you.",
    "An amount must leave a little SOL for fees. Works even while real trading is off. Solana transfers can't be undone.",
  ],
  scanner: [
    "🛰 /scanner: paper scanner status",
    "Send /scanner to see the scanner's version, trades, win rate, profit, profit factor, rugs and the latest labeller summary.",
    "Scanner alerts arrive on their own when a run starts, ends or something needs attention.",
    "/digest shows a numbers-only summary: scanner, recorder, wallet recorder, watcher and the box. It also arrives on its own at 08:00, 14:00 and 20:00 Lagos.",
    "/ping checks that Dax is awake: it answers Pong with the Telegram round trip in ms and how long Dax has been up. No answer means Dax is not listening.",
  ],
  chat: [
    "💬 /chat and /menu: modes",
    "1. /chat switches to chat mode: talk to Dax about anything.",
    "2. /trading switches back to trading mode (CA lookups).",
    "3. /menu shows buttons for Chat, Trading and Wallet.",
    "/reset clears the chat history. /myid shows your Telegram ID.",
  ],
};

// Other names people may type: /help stopreal shows the same page as /help enablereal
const ALIASES = {
  digest: "scanner",
  ping: "scanner",
  stopreal: "enablereal",
  balance: "account",
  menu: "chat",
  reset: "chat",
  myid: "chat",
};

export function helpText(topic) {
  const key = String(topic ?? "")
    .toLowerCase()
    .replace(/^\//, "");
  const page = HELP[ALIASES[key] ?? key];
  if (page) return page.join("\n");
  return [
    "🤖 Dax commands",
    "",
    "/trading: look up a token (paste its CA)",
    "/help buy: how buying works (tap the buttons under a token card)",
    "/positions: what you hold",
    "/sell <id>: sell a position",
    "/account: Paper or Real · /balance",
    "/wallet: your Solana wallet · /withdraw: send SOL out",
    "/enablereal · /stopreal: real-money switch",
    "/scanner: paper scanner status · /digest: numbers summary",
    "/ping: is Dax awake? Shows the reply time",
    "/chat · /menu · /reset · /myid",
    "",
    "For step-by-step help on one command, send /help and its name, e.g. /help sell",
  ].join("\n");
}

// The list Telegram shows when you type "/"
export const BOT_COMMANDS = [
  { command: "help", description: "All commands, or /help sell for steps" },
  { command: "trading", description: "Look up a token by its CA" },
  { command: "positions", description: "What you hold" },
  { command: "sell", description: "Sell a position: /sell 12" },
  { command: "account", description: "Switch Paper or Real" },
  { command: "balance", description: "Current account balance" },
  { command: "wallet", description: "Your Solana wallet" },
  { command: "withdraw", description: "Send SOL out: /withdraw <address> <amount|all>" },
  { command: "scanner", description: "Paper scanner status" },
  { command: "ping", description: "Is Dax awake? Reply time in ms" },
  { command: "chat", description: "Chat mode" },
  { command: "menu", description: "Mode buttons" },
  {
    command: "digest",
    description: "Numbers summary (also 08:00, 14:00, 20:00)",
  },
];
