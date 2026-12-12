const WSOL = 'So11111111111111111111111111111111111111112'
let cache = { price: null, at: 0 }

// Source 1: GeckoTerminal (slim-star's scanner and recorder use it too, so it is often rate limited)
async function fromGecko() {
  const res = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${WSOL}`)
  if (!res.ok) throw new Error(`geckoterminal ${res.status}`)
  const data = await res.json()
  return Number(data?.data?.attributes?.price_usd)
}

// Source 2: DexScreener, the SOL/USD-stablecoin pair with the most liquidity
async function fromDexScreener() {
  const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${WSOL}`)
  if (!res.ok) throw new Error(`dexscreener ${res.status}`)
  const pairs = await res.json()
  const best = pairs
    .filter((p) => p.baseToken?.address === WSOL && /^USD/.test(p.quoteToken?.symbol || ''))
    .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]
  return Number(best?.priceUsd)
}

export async function getSolPriceUsd() {
  if (cache.price && Date.now() - cache.at < 30_000) return cache.price
  const errors = []
  for (const source of [fromGecko, fromDexScreener]) {
    try {
      const price = await source()
      if (price > 0) {
        cache = { price, at: Date.now() }
        return price
      }
      errors.push(`${source.name}: no price`)
    } catch (e) {
      errors.push(e.message)
    }
  }
  console.warn('SOL price lookup failed:', errors.join(' | '))
  if (cache.price) return cache.price // stale beats invented
  throw new Error('SOL price unavailable')
}
