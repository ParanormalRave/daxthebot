import test from 'node:test';
import assert from 'node:assert/strict';
import { socialsFromPair } from '../socials.js';

test('no info block -> unknown (null), so the token is filled later', () => {
  assert.equal(socialsFromPair({}), null);
  assert.equal(socialsFromPair(null), null);
});
test('twitter + website', () => {
  assert.deepEqual(socialsFromPair({ info: { websites: [{ url: 'https://x.io' }], socials: [{ type: 'twitter', url: 'u' }] } }),
    { hasWebsite: 1, hasTwitter: 1, hasSocial: 1 });
});
test('telegram only', () => {
  assert.deepEqual(socialsFromPair({ info: { socials: [{ type: 'telegram' }] } }), { hasWebsite: 0, hasTwitter: 0, hasSocial: 1 });
});
test('info block with nothing in it -> known to have no socials', () => {
  assert.deepEqual(socialsFromPair({ info: { imageUrl: 'x' } }), { hasWebsite: 0, hasTwitter: 0, hasSocial: 0 });
});
