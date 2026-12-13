// The store list readers, against what the stores answered on 2026-12-13
// (Steam, IndieGala, GOG's section list, xbox.com's product list) and against
// hand-made answers where nothing was free that day (a GOG giveaway, a free
// Xbox game, Humble). Each hand-made one copies the real shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseSearchResults, searchUrl, fetchSteamFree } from '../lib/steam.js';
import { parseGiveaway } from '../lib/gog.js';
import { parseFreebies } from '../lib/indiegala.js';
import { parseHumbleSearch, fetchHumbleFree } from '../lib/humble.js';
import { parseDeals, parseEndDate, parsePreloadedState, localeFor, fetchXboxFree } from '../lib/xbox.js';
import { isClaimableKey, storeOfKey, storeOfUrl } from '../lib/stores.js';
import { pageKeyFor } from '../lib/pages.js';
import { decodeEntities, jsonObjectAt, slugify } from '../lib/util.js';

const text = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name) => JSON.parse(text(name));
const NOW = new Date('2026-12-13T12:00:00Z');

test('Steam: the -100% DLC list of 2026-12-13, read from the real answer', () => {
  const items = parseSearchResults(json('steam-search-dlc-2026-12-13.json').results_html, 'dlc');
  assert.deepEqual(items.map((i) => i.key), ['steam:app/844890', 'steam:app/4355450', 'steam:app/1300710', 'steam:app/3896600']);
  const hellraid = items.find((i) => i.appId === 1300710);
  assert.equal(hellraid.title, 'Dying Light - Hellraid');
  assert.equal(hellraid.url, 'https://store.steampowered.com/app/1300710/');
  assert.equal(hellraid.kind, 'dlc');
  assert.equal(hellraid.store, 'steam');
  assert.match(hellraid.image, /^https:\/\/shared\.akamai\.steamstatic\.com\//);
  assert.deepEqual(parseSearchResults(json('steam-search-games-2026-12-13.json').results_html, 'game'), []);
});

test('Steam: a row that is only discounted, or not an app page, is left out', () => {
  const row = (href, discount, price) => `<a href="${href}" class="search_result_row ds_collapse_flag"><span class="title">X &amp; Y</span>`
    + `<div class="discount_block" data-price-final="${price}" data-discount="${discount}"></div></a>`;
  const html = row('https://store.steampowered.com/app/1/X/', 90, 199) + row('https://store.steampowered.com/sub/2/', 100, 0)
    + row('https://store.steampowered.com/app/3/Y/', 100, 0);
  const items = parseSearchResults(html, 'game');
  assert.deepEqual(items.map((i) => i.key), ['steam:app/3']);
  assert.equal(items[0].title, 'X & Y');
  assert.throws(() => parseSearchResults(undefined, 'game'), /without a result list/);
});

test('Steam: both lists are asked, games and DLC, for your country, without cookies', async () => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push([url, init.credentials]);
    const dlc = url.includes('category1=21');
    return { ok: true, status: 200, json: async () => (dlc ? json('steam-search-dlc-2026-12-13.json') : json('steam-search-games-2026-12-13.json')) };
  };
  const items = await fetchSteamFree('BR', { fetchImpl });
  assert.equal(items.length, 4);
  assert.ok(asked.every(([url, credentials]) => url.includes('cc=br') && credentials === 'omit'));
  assert.match(searchUrl('BR', 998), /maxprice=free&specials=1/);
});

test('GOG: no giveaway on 2026-12-13 (the real section list)', () => {
  assert.equal(parseGiveaway(text('gog-home-2026-12-13.html'), NOW), null);
});

test('GOG: a running giveaway in the shape spin311 recorded', () => {
  const item = parseGiveaway(text('gog-home-giveaway-synthetic.html'), NOW);
  assert.deepEqual(item, {
    key: 'gog:test_giveaway_game', store: 'gog', title: 'Test Giveaway Game', kind: 'game',
    url: 'https://www.gog.com/en/game/test_giveaway_game', image: 'https://images.gog-statics.com/abc123.jpg',
    noPage: false, source: 'gog', start: '2026-12-13T13:00:00.000Z', end: '2026-12-15T13:00:00.000Z',
  });
  assert.equal(parseGiveaway(text('gog-home-giveaway-synthetic.html'), new Date('2026-12-16T00:00:00Z')), null, 'past its end');
});

test('GOG: a page without the store state is an error, not "no giveaway"', () => {
  assert.throws(() => parseGiveaway('<html>Just a moment...</html>', NOW), /no store state/);
});

test('IndieGala: the 8 freebies of 2026-12-13, with their product ids', () => {
  const items = parseFreebies(text('indiegala-freebies-2026-12-13.html'));
  assert.equal(items.length, 8);
  assert.deepEqual(items[0], {
    key: 'indiegala:my-darkest-witch', store: 'indiegala', title: 'My Darkest Witch', kind: 'game',
    url: 'https://freebies.indiegala.com/my-darkest-witch',
    image: 'https://www.indiegalacdn.com/imgs/devs/freebies/products/9303ce41-bad2-40e2-8b3f-728d85fcb2dc/prodmain/1761983673.png',
    productId: '9303ce41-bad2-40e2-8b3f-728d85fcb2dc', noPage: false, source: 'indiegala', start: null, end: null,
  });
  assert.deepEqual(items.map((i) => i.title).slice(1, 3), ['ANCIENT EVIL', 'Mysterious House']);
});

test('Humble: only items free now and paid normally; both price shapes', () => {
  const items = parseHumbleSearch({
    results: [
      { human_name: 'Free Game', human_url: 'free-game', current_price: { amount: 0, currency: 'USD' }, full_price: { amount: 19.99 }, sale_end: 1797500000, standard_carousel_image: 'https://hb.imgix.net/free.jpg' },
      { human_name: 'Old Shape', human_url: 'old-shape', current_price: [0, 'USD'], full_price: [9.99, 'USD'], sale_end: 32503680000 },
      { human_name: 'Cheap', human_url: 'cheap', current_price: { amount: 1.99 }, full_price: { amount: 19.99 } },
      { human_name: 'Always Free', human_url: 'always-free', current_price: { amount: 0 }, full_price: { amount: 0 } },
      { human_name: 'Bad Path', human_url: '../evil', current_price: { amount: 0 }, full_price: { amount: 5 } },
    ],
  }, NOW);
  assert.deepEqual(items.map((i) => i.key), ['humble:free-game', 'humble:old-shape']);
  assert.equal(items[0].url, 'https://www.humblebundle.com/store/free-game');
  assert.equal(items[0].end, new Date(1797500000 * 1000).toISOString());
  assert.equal(items[1].end, null, 'a far-future end means none');
  assert.throws(() => parseHumbleSearch({ error: 'x' }), /without a result list/);
});

test('Humble: a Cloudflare page instead of data is reported as a refusal (403)', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('not JSON'); } });
  await assert.rejects(fetchHumbleFree({ fetchImpl }), (error) => error.status === 403);
});

test('Xbox: the real US sale list of 2026-12-13 plus one free game', () => {
  const state = parsePreloadedState(text('xbox-sale-2026-12-13.html'));
  const { loaded, items } = parseDeals(state, 'en-US', NOW);
  assert.equal(loaded, true);
  assert.deepEqual(items.map((i) => i.key), ['xbox:9TESTFREE001'], 'the real ones are 90% off, not free');
  assert.equal(items[0].url, 'https://www.xbox.com/en-US/games/store/test-free-xbox-game/9TESTFREE001');
  assert.equal(items[0].end, '2026-12-20T09:59:59.000Z');
  assert.equal(parseDeals(parsePreloadedState(text('xbox-sale-unloaded-2026-12-13.html')), 'pt-BR', NOW).loaded, false);
});

test('Xbox: a market whose page comes without the list falls back to the US list', async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const page = url.includes('/pt-BR/') ? 'xbox-sale-unloaded-2026-12-13.html' : 'xbox-sale-2026-12-13.html';
    return { ok: true, status: 200, text: async () => text(page) };
  };
  const items = await fetchXboxFree('BR', { fetchImpl, now: NOW });
  assert.equal(asked.length, 2);
  assert.equal(items[0].url, 'https://www.xbox.com/pt-BR/games/store/test-free-xbox-game/9TESTFREE001', 'your own market\'s page');
  assert.equal(items[0].note, 'seen in the US list');
  assert.equal(localeFor('BR'), 'pt-BR');
  assert.equal(localeFor('ZZ'), 'en-US');
  assert.equal(parseEndDate('12/30/9998 00:00:00'), null);
});

test('store addresses and keys', () => {
  assert.equal(storeOfUrl('https://store.steampowered.com/app/1/'), 'steam');
  assert.equal(storeOfUrl('https://freebies.indiegala.com/x'), 'indiegala');
  assert.equal(storeOfUrl('http://www.gog.com/'), null, 'https only');
  assert.equal(storeOfUrl('https://evil.example/store.epicgames.com'), null);
  assert.equal(storeOfKey('p/skull'), 'epic');
  assert.equal(storeOfKey('steam:app/1'), 'steam');
  assert.ok(isClaimableKey('steam:app/1300710'));
  assert.ok(isClaimableKey('xbox:9TESTFREE001'));
  assert.ok(!isClaimableKey('steam:app/1/../2'));
  assert.ok(!isClaimableKey('title/x'), 'no store page, nothing to claim');
  assert.equal(pageKeyFor('steam', 'https://store.steampowered.com/agecheck/app/1300710/'), 'steam:app/1300710');
  assert.equal(pageKeyFor('indiegala', 'https://freebies.indiegala.com/my-darkest-witch'), 'indiegala:my-darkest-witch');
  assert.equal(pageKeyFor('indiegala', 'https://www.indiegala.com/login'), null);
  assert.equal(pageKeyFor('gog', 'https://www.gog.com/en/', { store: 'gog', key: 'gog:x' }), 'gog:x');
});

test('helpers', () => {
  assert.equal(decodeEntities('A &amp; B &#39;C&#x27; &quot;D&quot;'), 'A & B \'C\' "D"');
  assert.equal(slugify('Dead Island 2: Gold!'), 'dead-island-2-gold');
  assert.deepEqual(jsonObjectAt('x = {"a":"}{","b":{"c":1}}; y', 4), { a: '}{', b: { c: 1 } });
});
