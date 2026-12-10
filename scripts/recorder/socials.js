// Socials from a DexScreener pair: pair.info = { websites: [{ url }], socials: [{ type, url }] }.
// Returns null when the pair has no info block (unknown), otherwise 0/1 flags.
const SOCIAL_TYPES = new Set(['twitter', 'telegram', 'discord']);

export function socialsFromPair(pair) {
  const info = pair?.info;
  if (!info || typeof info !== 'object') return null;
  const types = new Set((Array.isArray(info.socials) ? info.socials : []).map((s) => String(s?.type || '').toLowerCase()));
  const hasWebsite = Array.isArray(info.websites) && info.websites.some((w) => w && w.url) ? 1 : 0;
  const hasTwitter = types.has('twitter') || types.has('x') ? 1 : 0;
  const hasSocial = hasTwitter || [...SOCIAL_TYPES].some((t) => types.has(t)) ? 1 : 0;
  return { hasWebsite, hasTwitter, hasSocial };
}
