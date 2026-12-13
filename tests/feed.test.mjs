import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  claimUrl, describe, feedUrl, keyFromUrl, kindOf, normalizeSlug, parseFeed, resolveSlug,
} from '../lib/feed.js';

// Epic's real feed on 2026-12-12, saved for BR, US and RU.
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const DEC_12 = new Date('2026-12-12T23:00:00Z');

test('BR feed: Skull and Bones is free now; Mystery Game 2 comes next, with no store page yet', () => {
  const { current, upcoming } = parseFeed(fixture('feed-2026-12-12-BR.json'), DEC_12);
  assert.equal(current.length, 1);
  assert.equal(current[0].key, 'p/skull-and-bones--deluxe-edition');
  assert.equal(current[0].title, 'Skull and Bones Deluxe Edition');
  assert.equal(current[0].kind, 'game');
  assert.equal(current[0].noPage, false);
  assert.equal(current[0].end, '2026-12-17T16:00:00.000Z');
  assert.equal(current[0].url, 'https://store.epicgames.com/en-US/p/skull-and-bones--deluxe-edition');
  assert.match(current[0].image, /^https:\/\/cdn1\.epicgames\.com\//);
  assert.equal(upcoming.length, 1);
  assert.equal(upcoming[0].title, 'Mystery Game 2 - Holiday Sale 2026');
  assert.equal(upcoming[0].noPage, true);
  assert.equal(upcoming[0].start, '2026-12-17T16:00:00.000Z');
});

test('US feed lists the same games as BR today', () => {
  const br = parseFeed(fixture('feed-2026-12-12-BR.json'), DEC_12);
  const us = parseFeed(fixture('feed-2026-12-12-US.json'), DEC_12);
  assert.deepEqual(us.current.map((i) => i.key), br.current.map((i) => i.key));
});

test('RU feed: Skull and Bones is missing, its promotion is not active there', () => {
  const { current, upcoming } = parseFeed(fixture('feed-2026-12-12-RU.json'), DEC_12);
  assert.equal(current.length, 0);
  assert.equal(upcoming.length, 1);
});

test('once its window has passed, a game is no longer current', () => {
  const { current } = parseFeed(fixture('feed-2026-12-12-US.json'), new Date('2026-12-17T16:00:01Z'));
  assert.equal(current.length, 0);
});

test('an answer without a list is an error, not an empty week', () => {
  assert.throws(() => parseFeed({ errors: [{ message: 'boom' }] }), /without a game list/);
});

test('slugs: junk means no store page, paths are cut to one segment', () => {
  assert.equal(normalizeSlug('[]'), '');
  assert.equal(normalizeSlug('cardpocalypse/home'), 'cardpocalypse');
  assert.equal(normalizeSlug('/hades/'), 'hades');
  assert.equal(normalizeSlug(''), '');
  assert.equal(normalizeSlug(null), '');
  assert.equal(resolveSlug({ catalogNs: { mappings: [{ pageSlug: 'real-page' }] }, productSlug: 'legacy/home' }), 'real-page');
  assert.equal(resolveSlug({ catalogNs: { mappings: [] }, offerMappings: [], productSlug: 'legacy/home' }), 'legacy');
  assert.equal(resolveSlug({ productSlug: '[]', customAttributes: [{ key: 'com.epicgames.app.productSlug', value: '[]' }] }), '');
});

test('kinds, and bundles use /bundle/', () => {
  assert.equal(kindOf({ offerType: 'ADD_ON' }), 'dlc');
  assert.equal(kindOf({ offerType: 'DLC' }), 'dlc');
  assert.equal(kindOf({ offerType: 'OTHERS', categories: [{ path: 'addons/durable' }] }), 'dlc');
  assert.equal(kindOf({ offerType: 'BUNDLE' }), 'bundle');
  assert.equal(kindOf({ offerType: 'OTHERS', categories: [{ path: 'freegames' }, { path: 'games' }] }), 'game');
  const bundle = describe({ title: 'Pack', offerType: 'BUNDLE', productSlug: 'the-pack' }, 'feed');
  assert.equal(bundle.key, 'bundle/the-pack');
  assert.equal(claimUrl(bundle.key), 'https://store.epicgames.com/en-US/bundle/the-pack?lang=en-US');
});

test('keyFromUrl reads store product pages in any locale, and nothing else', () => {
  assert.equal(keyFromUrl('https://store.epicgames.com/en-US/p/skull-and-bones--deluxe-edition?lang=en-US'), 'p/skull-and-bones--deluxe-edition');
  assert.equal(keyFromUrl('https://store.epicgames.com/pt-BR/p/hades'), 'p/hades');
  assert.equal(keyFromUrl('https://store.epicgames.com/p/hades'), 'p/hades');
  assert.equal(keyFromUrl('https://store.epicgames.com/en-US/bundle/the-pack'), 'bundle/the-pack');
  assert.equal(keyFromUrl('https://store.epicgames.com/en-US/'), null);
  assert.equal(keyFromUrl('https://store.epicgames.com/en-US/free-games'), null);
  assert.equal(keyFromUrl('https://www.epicgames.com/store/en-US/p/hades'), null);
  assert.equal(keyFromUrl('http://store.epicgames.com/en-US/p/hades'), null);
  assert.equal(keyFromUrl('not a url'), null);
});

test('the feed is asked for one country', () => {
  assert.match(feedUrl('BR'), /\?locale=en-US&country=BR&allowCountries=BR$/);
});
