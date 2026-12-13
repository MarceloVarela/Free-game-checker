import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FREE_ADDONS_QUERY, FREE_SALES_QUERY, GRAPHQL_URL, MAX_ADDONS_PER_GAME, NAMESPACE_LOOKUP_QUERY,
  fetchFreeAddons, fetchFreeSales, matchNamespace, parseFreeAddons, parseFreeSales,
} from '../lib/search.js';

const answer = JSON.parse(readFileSync(new URL('./fixtures/search-answer.json', import.meta.url), 'utf8'));
const DEC_12 = new Date('2026-12-12T23:00:00Z');

// A fetch stand-in that answers each call from a list and records what it got.
function fakeFetch(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = answers.shift();
    return { ok: next.status === undefined, status: next.status ?? 200, json: async () => next };
  };
  return { fetchImpl, calls };
}

test('-100% search: a paid game and a DLC are kept; consumables, always-free, mobile, demos and ended sales are not', () => {
  const items = parseFreeSales(answer.data.Catalog.searchStore.elements, DEC_12);
  assert.deepEqual(items.map((i) => [i.key, i.kind]), [
    ['p/paid-game', 'game'],
    ['p/paid-game--story-dlc', 'dlc'],
  ]);
  assert.equal(items[0].end, '2026-12-19T16:00:00.000Z');
  assert.equal(items[0].namespace, 'aaaa1111bbbb2222');
  assert.equal(items[1].end, '2026-12-20T16:00:00.000Z', 'the end comes from the price rule when there is no promotion');
  assert.equal(items[0].source, 'sale');
});

test('fetchFreeSales posts the query without cookies and reads every page', async () => {
  const page1 = structuredClone(answer);
  page1.data.Catalog.searchStore.paging = { count: 7, total: 8 };
  const page2 = { data: { Catalog: { searchStore: { elements: [], paging: { count: 0, total: 8 } } } } };
  const { fetchImpl, calls } = fakeFetch(page1, page2);
  const items = await fetchFreeSales('BR', { fetchImpl, now: DEC_12 });
  assert.equal(items.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, GRAPHQL_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].body.query, FREE_SALES_QUERY);
  assert.deepEqual(calls[0].body.variables, { count: 40, start: 0, country: 'BR' });
  assert.equal(calls[1].body.variables.start, 7);
});

test('a refused search is an error the check reports', async () => {
  const { fetchImpl } = fakeFetch({ status: 403 });
  await assert.rejects(fetchFreeSales('US', { fetchImpl }), /HTTP 403/);
  const { fetchImpl: withErrors } = fakeFetch({ errors: [{ message: 'Unknown argument' }] });
  await assert.rejects(fetchFreeSales('US', { fetchImpl: withErrors }), /Unknown argument/);
});

test("the game's namespace comes from the real offer, never the feed's placeholder", () => {
  const elements = [
    { title: 'Skull and Bones Deluxe Edition', namespace: 'd5241c76f178492ea1540fce45616757', offerType: 'OTHERS', productSlug: 'skull-and-bones--deluxe-edition', categories: [{ path: 'freegames/vaulted' }] },
    { title: 'Skull and Bones Deluxe Edition', namespace: 'realns0123', offerType: 'EDITION', catalogNs: { mappings: [{ pageSlug: 'skull-and-bones--deluxe-edition' }] } },
    { title: 'Skull and Bones', namespace: 'realns0123', offerType: 'BASE_GAME', catalogNs: { mappings: [{ pageSlug: 'skull-and-bones' }] } },
  ];
  assert.equal(matchNamespace(elements, 'skull-and-bones--deluxe-edition'), 'realns0123');
  assert.equal(matchNamespace(elements, 'something-else'), null);
});

test(`free add-ons: free DLC kept, paid and consumable dropped, at most ${MAX_ADDONS_PER_GAME}`, () => {
  const free = (n) => ({ title: `Pack ${n}`, offerType: 'ADD_ON', productSlug: `game--pack-${n}`, categories: [{ path: 'addons/durable' }], price: { totalPrice: { discountPrice: 0, originalPrice: 0 } } });
  const elements = [
    { title: 'Season Pass', offerType: 'DLC', productSlug: 'game--season-pass', price: { totalPrice: { discountPrice: 1999, originalPrice: 1999 } } },
    { title: 'Coins', offerType: 'ADD_ON', productSlug: 'game--coins', categories: [{ path: 'addons/consumable' }], price: { totalPrice: { discountPrice: 0, originalPrice: 0 } } },
    ...Array.from({ length: 12 }, (_, n) => free(n)),
  ];
  const items = parseFreeAddons(elements);
  assert.equal(items.length, MAX_ADDONS_PER_GAME);
  assert.ok(items.every((i) => i.kind === 'dlc' && i.source === 'addon' && i.key.startsWith('p/game--pack-')));
});

test('fetchFreeAddons looks the game up by title, then asks for its free add-ons', async () => {
  const lookup = { data: { Catalog: { searchStore: { elements: [{ title: 'Hades', namespace: 'hadesns01', offerType: 'BASE_GAME', productSlug: 'hades' }] } } } };
  const addons = { data: { Catalog: { searchStore: { elements: [{ title: 'Hades Soundtrack', offerType: 'ADD_ON', productSlug: 'hades--bonus', price: { totalPrice: { discountPrice: 0, originalPrice: 0 } } }] } } } };
  const { fetchImpl, calls } = fakeFetch(lookup, addons);
  const found = await fetchFreeAddons({ slug: 'hades', title: 'Hades' }, 'BR', { fetchImpl });
  assert.equal(found.namespace, 'hadesns01');
  assert.deepEqual(found.items.map((i) => i.key), ['p/hades--bonus']);
  assert.equal(calls[0].body.query, NAMESPACE_LOOKUP_QUERY);
  assert.deepEqual(calls[0].body.variables, { keywords: 'Hades', country: 'BR' });
  assert.equal(calls[1].body.query, FREE_ADDONS_QUERY);
  assert.deepEqual(calls[1].body.variables, { namespace: 'hadesns01', country: 'BR' });
});

test('fetchFreeAddons stops when the game is not found', async () => {
  const { fetchImpl, calls } = fakeFetch({ data: { Catalog: { searchStore: { elements: [] } } } });
  const found = await fetchFreeAddons({ slug: 'nope', title: 'Nope' }, 'BR', { fetchImpl });
  assert.deepEqual(found, { namespace: null, items: [] });
  assert.equal(calls.length, 1);
});
