// Tests for the pure helpers in lib.js (no DOM needed): `node --test test/`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = { self: {} };
vm.runInNewContext(readFileSync(new URL('../lib.js', import.meta.url), 'utf8'), ctx);
const L = ctx.self.SGR;

test('parsePrice handles EU and US separators', () => {
  assert.equal(L.parsePrice('€ 1.234,56').value, 1234.56);
  assert.equal(L.parsePrice('€49,99').value, 49.99);
  assert.equal(L.parsePrice('$1,234.56').value, 1234.56);
  assert.equal(L.parsePrice('€ 1.234').value, 1234);
  assert.equal(L.parsePrice('€59.99').value, 59.99);
});

test('parseRating and parseCount', () => {
  assert.equal(L.parseRating('4,3 out of 5 stars'), 4.3);
  assert.equal(L.parseCount('1.2K'), 1200);
  assert.equal(L.parseCount('587 ratings'), 587);
});

test('isGoogleBlock: real results are not a block, captcha and empty JS gate are', () => {
  const gate = 'Please click here if you are not redirected within a few seconds';
  assert.equal(L.isGoogleBlock(`<div class="pla-unit"></div>${gate}`, 'https://www.google.com/search?q=x'), false);
  assert.equal(L.isGoogleBlock(gate, 'https://www.google.com/search?q=x'), true);
  assert.equal(L.isGoogleBlock('', 'https://www.google.com/sorry/index'), true);
});

test('isBolBlock: bot-check page vs result page', () => {
  assert.equal(L.isBolBlock('<html>Powered and protected by Privacy</html>', 200), true);
  assert.equal(L.isBolBlock('x'.repeat(30000) + '<a href="/nl/nl/p/bosch-psm/9200000012345678/">', 200), false);
  assert.equal(L.isBolBlock('', 429), true);
});

test('model numbers: hit for the same model, conflict for a sibling', () => {
  const info = L.modelInfo('Braun MultiMix 5 hand mixer');
  assert.ok(L.modelAdjust(info, 'Braun MultiMix 5 HM 5100 Handmixer').hit);
  assert.ok(L.modelAdjust(info, 'Braun MultiMix 2 HM 1010').conflict);
});

test('accessories are recognised', () => {
  assert.ok(L.isAccessory('Sennheiser HD 450BT headphones', 'Sennheiser', 'Replacement ear pads for Sennheiser HD 450BT'));
  assert.ok(!L.isAccessory('Sennheiser HD 450BT headphones', 'Sennheiser', 'Sennheiser HD 450BT wireless headphones'));
});

test('summarize picks the cheapest sure offer and ignores outliers', () => {
  const offers = [
    { score: 0.9, price: 60, currency: 'EUR', rating: 4.5, count: 100, asin: 'A' },
    { score: 0.85, price: 52, currency: 'EUR', rating: 4.4, count: 10 },
    { score: 0.88, price: 9, currency: 'EUR' }, // under 40% of the median: a spare part
    { score: 0.4, price: 30, currency: 'EUR' }, // not sure
  ];
  const s = L.summarize(offers);
  assert.equal(s.found, true);
  assert.equal(s.unsure, false);
  assert.equal(s.price, 52);
  assert.equal(s.rating, 4.5);
});

test('summarize marks weak matches unsure', () => {
  const s = L.summarize([{ score: 0.45, price: 20, currency: 'EUR' }]);
  assert.equal(s.unsure, true);
});
