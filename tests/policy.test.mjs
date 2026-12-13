import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseFeed } from '../lib/feed.js';
import {
  HOUR, PAUSE_MAX_MS, PAUSE_MIN_MS, badgeFor, elsewhereToNotify, guessCountry, mergeCatalog,
  needsDropRecheck, nextDropAt, pickToClaim, randomPauseMs, signedOutNotice, waitingItems,
  limitSignedOut, manualToNotify, signedOutStores,
} from '../lib/policy.js';
import { sanitizeSettings } from '../lib/state.js';

const DEC_12 = new Date('2026-12-12T23:00:00Z');
const feed = (country, now = DEC_12) => parseFeed(JSON.parse(readFileSync(new URL(`./fixtures/feed-2026-12-12-${country}.json`, import.meta.url), 'utf8')), now);
const SKULL = 'p/skull-and-bones--deluxe-edition';
const iso = (date, plusMs = 0) => new Date(date.getTime() + plusMs).toISOString();

const game = (key, extra = {}) => ({ key, title: key, kind: 'game', status: 'current', noPage: false, freeHere: true, sources: ['feed'], ...extra });

test('Brazil + US: Skull and Bones is free for you', () => {
  const items = mergeCatalog({ here: { feed: feed('BR'), sales: [] }, base: { feed: feed('US'), sales: [] } });
  const skull = items.find((i) => i.key === SKULL);
  assert.equal(skull.status, 'current');
  assert.equal(skull.freeHere, true);
  assert.equal(skull.freeElsewhere, false);
  assert.equal(items.find((i) => i.status === 'upcoming').title, 'Mystery Game 2 - Holiday Sale 2026');
});

test('Russia + US: Skull and Bones is free elsewhere only', () => {
  const items = mergeCatalog({ here: { feed: feed('RU'), sales: [] }, base: { feed: feed('US'), sales: [] } });
  const skull = items.find((i) => i.key === SKULL);
  assert.equal(skull.freeHere, false);
  assert.equal(skull.freeElsewhere, true);
  assert.deepEqual(elsewhereToNotify(items, {}, {}).map((i) => i.key), [SKULL]);
  assert.deepEqual(elsewhereToNotify(items, {}, { [SKULL]: iso(DEC_12) }), [], 'told once');
});

test("a list that didn't answer proves nothing: free here is unknown, not false", () => {
  const noFeed = mergeCatalog({ here: { feed: null, sales: [] }, base: { feed: feed('US'), sales: [] } });
  assert.equal(noFeed.find((i) => i.key === SKULL).freeHere, null);
  const sale = { key: 'p/paid-game', title: 'Paid', kind: 'game', source: 'sale', start: null, end: null };
  assert.equal(mergeCatalog({ here: { feed: feed('BR'), sales: [] }, base: { feed: feed('US'), sales: [sale] } }).find((i) => i.key === 'p/paid-game').freeHere, false);
  assert.equal(mergeCatalog({ here: { feed: feed('BR'), sales: null }, base: { feed: feed('US'), sales: [sale] } }).find((i) => i.key === 'p/paid-game').freeHere, null);
});

test('your country is the US: one list, everything free here', () => {
  const items = mergeCatalog({ here: { feed: feed('US'), sales: [] } });
  assert.equal(items.find((i) => i.key === SKULL).freeHere, true);
});

test('free add-ons found for a game join the list as current DLC', () => {
  const addon = { key: 'p/game--pack', title: 'Pack', kind: 'dlc', source: 'addon', start: null, end: null };
  const items = mergeCatalog({ here: { feed: feed('BR'), sales: [] }, addons: [addon] });
  const found = items.find((i) => i.key === 'p/game--pack');
  assert.equal(found.status, 'current');
  assert.equal(found.freeHere, true);
});

test('pickToClaim: done games skipped, failures wait 5 h, "not for you" waits a day, manual waits for nothing', () => {
  const items = [game('p/a'), game('p/b'), game('p/c'), game('p/d', { freeHere: false }), game('p/e')];
  const records = {
    'p/a': { result: 'claimed' },
    'p/b': { result: 'failed', lastTry: iso(DEC_12, -2 * HOUR) },
    'p/c': { result: 'failed', lastTry: iso(DEC_12, -6 * HOUR) },
    'p/d': { result: 'notFreeHere', lastTry: iso(DEC_12, -5 * HOUR) },
    'p/e': { result: 'owned' },
  };
  assert.deepEqual(pickToClaim({ items, records, now: DEC_12 }).map((i) => i.key), ['p/c']);
  assert.deepEqual(pickToClaim({ items, records, now: DEC_12, manual: true }).map((i) => i.key), ['p/b', 'p/c', 'p/d']);
  records['p/d'].lastTry = iso(DEC_12, -25 * HOUR);
  assert.deepEqual(pickToClaim({ items, records, now: DEC_12 }).map((i) => i.key), ['p/c', 'p/d']);
});

test('pickToClaim: base games before DLC; DLC switch; no store page; open tabs; picks', () => {
  const items = [
    game('p/dlc-1', { kind: 'dlc' }),
    game('p/elsewhere', { freeHere: false }),
    game('p/unknown', { freeHere: null }),
    game('p/game-1'),
    game('title/mystery', { noPage: true }),
    game('p/upcoming', { status: 'upcoming' }),
  ];
  assert.deepEqual(pickToClaim({ items, now: DEC_12 }).map((i) => i.key), ['p/game-1', 'p/unknown', 'p/elsewhere', 'p/dlc-1']);
  assert.deepEqual(pickToClaim({ items, now: DEC_12, claimDlc: false }).map((i) => i.key), ['p/game-1', 'p/unknown', 'p/elsewhere']);
  assert.deepEqual(pickToClaim({ items, now: DEC_12, openKeys: new Set(['p/game-1']) }).map((i) => i.key), ['p/unknown', 'p/elsewhere', 'p/dlc-1']);
  assert.deepEqual(pickToClaim({ items, now: DEC_12, onlyKeys: ['p/dlc-1'], claimDlc: false }).map((i) => i.key), ['p/dlc-1']);
});

test('next drop check: 3 minutes after Thursday 16:00 UTC', () => {
  const items = mergeCatalog({ here: { feed: feed('BR'), sales: [] } });
  assert.equal(nextDropAt(items, DEC_12).toISOString(), '2026-12-17T16:03:00.000Z');
  assert.equal(nextDropAt([], DEC_12), null);
});

test('after a drop, a game with no store page yet (or a late feed) means another look in 15 min, for 2 h', () => {
  const items = mergeCatalog({ here: { feed: feed('BR'), sales: [] } });
  assert.equal(needsDropRecheck(items, DEC_12), false);
  // The feed still announces Mystery Game 2 after its start: it lags.
  assert.equal(needsDropRecheck(items, new Date('2026-12-17T16:10:00Z')), true);
  assert.equal(needsDropRecheck(items, new Date('2026-12-17T18:30:00Z')), false);
  const revealedLate = [game('title/mystery-game-2', { noPage: true, start: '2026-12-17T16:00:00.000Z' })];
  assert.equal(needsDropRecheck(revealedLate, new Date('2026-12-17T16:30:00Z')), true);
});

test('signed-out notice: once, again when the games change, every 12 h, and a last chance under 6 h', () => {
  const waiting = [game('p/a', { end: iso(DEC_12, 48 * HOUR) })];
  const first = signedOutNotice({ waiting, prev: null, now: DEC_12 });
  assert.equal(first.notify, true);
  const later = signedOutNotice({ waiting, prev: first.next, now: new Date(DEC_12.getTime() + 6 * HOUR) });
  assert.equal(later.notify, false);
  const after12 = signedOutNotice({ waiting, prev: first.next, now: new Date(DEC_12.getTime() + 12 * HOUR) });
  assert.equal(after12.notify, true);
  const changed = signedOutNotice({ waiting: [...waiting, game('p/b')], prev: first.next, now: new Date(DEC_12.getTime() + HOUR) });
  assert.equal(changed.notify, true);
  const lastChanceAt = new Date(DEC_12.getTime() + 43 * HOUR);
  const lastChance = signedOutNotice({ waiting, prev: first.next, now: lastChanceAt });
  assert.equal(lastChance.notify, true);
  assert.equal(lastChance.lastChance, true);
  assert.equal(signedOutNotice({ waiting, prev: lastChance.next, now: new Date(lastChanceAt.getTime() + HOUR) }).notify, false);
  assert.equal(signedOutNotice({ waiting: [], prev: null, now: DEC_12 }), null);
});

test('waiting items leave out done, not-for-you, elsewhere and no-page games', () => {
  const items = [game('p/a'), game('p/b'), game('p/c', { freeHere: false }), game('title/x', { noPage: true }), game('p/d')];
  const records = { 'p/a': { result: 'claimed' }, 'p/d': { result: 'needsBaseGame' } };
  assert.deepEqual(waitingItems(items, records).map((i) => i.key), ['p/b']);
});

test('badge', () => {
  assert.equal(badgeFor({ runActive: true }).text, '…');
  assert.equal(badgeFor({ signedOutWaiting: 1 }).text, '!');
  assert.equal(badgeFor({ signedOutWaiting: 0 }).text, '');
  assert.equal(badgeFor({ problems: 1 }).text, '!');
  assert.equal(badgeFor({ newClaims: 2 }).text, '2');
  assert.equal(badgeFor({}).text, '');
});

test('country guess: time zone first, then the browser language', () => {
  assert.equal(guessCountry('America/Sao_Paulo', 'en-US'), 'BR');
  assert.equal(guessCountry('America/New_York', 'en-US'), 'US');
  assert.equal(guessCountry('Etc/UTC', 'pt-BR'), 'BR');
  assert.equal(guessCountry('Etc/UTC', 'en'), 'US');
});

test('pause between Epic checkouts stays in 30-90 s; the other stores wait 5-15 s', () => {
  assert.equal(randomPauseMs(() => 0), PAUSE_MIN_MS);
  assert.equal(randomPauseMs(() => 0.999999), PAUSE_MAX_MS);
  assert.equal(randomPauseMs(() => 0, 'steam'), 5_000);
  assert.equal(randomPauseMs(() => 0.999999, 'indiegala'), 15_000);
});

test('settings are cleaned of anything unexpected', () => {
  assert.deepEqual(sanitizeSettings({ auto: 'yes', intervalHours: 7, country: 'br', claimDlc: false, extra: 1, stores: { steam: false, evil: true } }), {
    auto: true, intervalHours: 6, country: '', claimDlc: false, notifyClaimed: true, notifyElsewhere: true, notifyManual: true,
    stores: { epic: true, steam: false, gog: true, indiegala: true, humble: true, xbox: true },
  });
  assert.equal(sanitizeSettings({ country: 'BR', intervalHours: '12' }).intervalHours, 12);
});

test('every store in one queue: games before DLC, Epic first, manual stores never queued, stores you turned off skipped', () => {
  const items = [
    { key: 'steam:app/2', store: 'steam', kind: 'dlc', status: 'current', freeHere: true },
    { key: 'humble:free-game', store: 'humble', kind: 'game', status: 'current', freeHere: true },
    { key: 'indiegala:freebie', store: 'indiegala', kind: 'game', status: 'current', freeHere: true },
    { key: 'steam:app/1', store: 'steam', kind: 'game', status: 'current', freeHere: true },
    { key: 'p/epic-dlc', store: 'epic', kind: 'dlc', status: 'current', freeHere: true },
    { key: 'p/epic-game', store: 'epic', kind: 'game', status: 'current', freeHere: true },
    { key: 'gog:giveaway', store: 'gog', kind: 'game', status: 'current', freeHere: true },
    { key: 'xbox:9TESTFREE001', store: 'xbox', kind: 'game', status: 'current', freeHere: true },
  ];
  assert.deepEqual(pickToClaim({ items }).map((i) => i.key),
    ['p/epic-game', 'steam:app/1', 'gog:giveaway', 'indiegala:freebie', 'p/epic-dlc', 'steam:app/2']);
  assert.deepEqual(pickToClaim({ items, stores: { steam: false } }).map((i) => i.key),
    ['p/epic-game', 'gog:giveaway', 'indiegala:freebie', 'p/epic-dlc']);
  assert.deepEqual(pickToClaim({ items, stores: { steam: false }, onlyKeys: ['steam:app/1'] }).map((i) => i.key), ['steam:app/1'], 'a pick ignores the switch');
});

test('a store you are signed out of gets one probe tab; the others are untouched', () => {
  const picked = [
    { key: 'p/a', store: 'epic' }, { key: 'steam:app/1', store: 'steam' }, { key: 'steam:app/2', store: 'steam' }, { key: 'p/b', store: 'epic' },
  ];
  assert.deepEqual(limitSignedOut(picked, { steam: false, epic: true }).map((i) => i.key), ['p/a', 'steam:app/1', 'p/b']);
});

test('signed-out stores with something waiting; Humble and Xbox told once', () => {
  const items = [
    { key: 'steam:app/1', store: 'steam', kind: 'game', status: 'current', freeHere: true },
    { key: 'gog:x', store: 'gog', kind: 'game', status: 'current', freeHere: true },
    { key: 'humble:h', store: 'humble', kind: 'game', status: 'current', freeHere: true },
    { key: 'xbox:9TESTFREE001', store: 'xbox', kind: 'game', status: 'current', freeHere: true },
  ];
  const records = { 'gog:x': { result: 'owned' } };
  assert.deepEqual(signedOutStores(items, records, { steam: false, gog: false, epic: false }), ['steam']);
  assert.deepEqual(manualToNotify(items, {}, { 'humble:h': '2026-12-13T00:00:00Z' }).map((i) => i.key), ['xbox:9TESTFREE001']);
  assert.deepEqual(manualToNotify(items, {}, {}, { xbox: false }).map((i) => i.key), ['humble:h']);
  assert.deepEqual(waitingItems(items, {}).map((i) => i.key), ['steam:app/1', 'gog:x'], 'manual stores never wait on the extension');
});
