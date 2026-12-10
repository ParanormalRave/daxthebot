// Terminal colours for logs (pm2 logs shows them). Set NO_COLOR=1 in .env to turn them off.
const on = !process.env.NO_COLOR;
const wrap = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const green = wrap('32');   // good: recorded, watching, started
export const red = wrap('31');     // problems and "would sell"
export const yellow = wrap('33');  // warnings and notes
export const cyan = wrap('36');    // info
export const dim = wrap('2');      // timestamps
