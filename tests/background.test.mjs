// background.js against a fake chrome.* and a fake fetch: whole checks, from
// the alarm to the last claim tab, without a browser.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const FEEDS = { BR: fixture('feed-2026-12-12-BR.json'), US: fixture('feed-2026-12-12-US.json'), RU: fixture('feed-2026-12-12-RU.json') };
const SALES = fixture('search-answer.json');
const EMPTY_SEARCH = { data: { Catalog: { searchStore: { elements: [], paging: { count: 0, total: 0 } } } } };
const SKULL = 'p/skull-and-bones--deluxe-edition';
const SKULL_URL = `https://store.epicgames.com/en-US/${SKULL}?lang=en-US`;
const START = new Date('2026-12-12T23:00:00Z');

mock.timers.enable({ apis: ['Date'], now: START });

function fakeChrome() {
  const store = {};
  const listeners = {};
  const on = (name) => ({ addListener: (fn) => { (listeners[name] ??= []).push(fn); } });
  const alarms = new Map();
  const tabs = new Map();
  const created = { tabs: [], notifications: [], updates: [] };
  const notifications = new Map();
  const badge = { text: '', color: '', title: '' };
  let nextTabId = 100;
  const chrome = {
    runtime: {
      id: 'ext',
      getURL: (path) => `chrome-extension://ext/${path}`,
      onInstalled: on('installed'), onStartup: on('startup'), onMessage: on('message'),
    },
    storage: {
      local: {
        get: async (keys) => {
          const list = keys == null ? Object.keys(store) : [].concat(keys);
          return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
        },
        set: async (values) => { for (const [k, v] of Object.entries(values)) store[k] = structuredClone(v); },
      },
    },
    alarms: {
      create: async (name, info) => { alarms.set(name, info); },
      get: async (name) => (alarms.has(name) ? { name, ...alarms.get(name) } : undefined),
      clear: async (name) => alarms.delete(name),
      onAlarm: on('alarm'),
    },
    tabs: {
      create: async ({ url }) => {
        const tab = { id: nextTabId++, url, windowId: 1 };
        tabs.set(tab.id, tab);
        created.tabs.push(url);
        return { ...tab };
      },
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`no tab ${id}`);
        return { ...tabs.get(id) };
      },
      remove: async (id) => {
        if (!tabs.delete(id)) throw new Error(`no tab ${id}`);
        for (const fn of listeners.removed ?? []) fn(id);
      },
      update: async (id, props) => {
        created.updates.push({ id, ...props });
        if (props.url && tabs.has(id)) tabs.get(id).url = props.url;
        return tabs.get(id);
      },
      query: async () => [],
      onRemoved: on('removed'),
    },
    windows: {
      create: async ({ url }) => {
        const tab = { id: nextTabId++, url, windowId: 2 };
        tabs.set(tab.id, tab);
        return { id: 2, tabs: [tab] };
      },
      update: async () => ({}),
    },
    notifications: {
      create: async (id, options) => { notifications.set(id, options); created.notifications.push(id); return id; },
      clear: async (id) => notifications.delete(id),
      onClicked: on('notificationClicked'),
    },
    action: {
      setBadgeText: async ({ text }) => { badge.text = text; },
      setBadgeBackgroundColor: async ({ color }) => { badge.color = color; },
      setTitle: async ({ title }) => { badge.title = title; },
    },
  };
  return { chrome, store, listeners, alarms, tabs, notifications, badge, created };
}

function fakeFetch({ feeds = FEEDS, sales = () => SALES, lookup = EMPTY_SEARCH, addons = EMPTY_SEARCH } = {}) {
  const answer = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) });
  return async (url, init = {}) => {
    const address = String(url);
    if (address.startsWith('https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions')) {
      return answer(feeds[new URL(address).searchParams.get('country')]);
    }
    if (address === 'https://store.epicgames.com/graphql') {
      const body = JSON.parse(init.body);
      if (body.query.includes('onSale: true')) return answer(sales(body.variables.country));
      if (body.query.includes('keywords:')) return answer(lookup);
      if (body.query.includes('category: "addons"')) return answer(addons);
    }
    throw new Error(`unexpected fetch ${address}`);
  };
}

// Everything async in the fakes resolves at once, so a few macrotask turns
// let a whole chain of events finish.
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

let instance = 0;
async function boot({ settings, fetchImpl = fakeFetch() } = {}) {
  const fake = fakeChrome();
  if (settings) fake.store.settings = settings;
  globalThis.chrome = fake.chrome;
  globalThis.fetch = fetchImpl;
  await import(`../background.js?instance=${++instance}`);
  const fire = async (name, ...args) => {
    for (const fn of fake.listeners[name] ?? []) fn(...args);
    await flush();
  };
  const send = async (message, sender) => {
    const reply = await new Promise((resolve) => { fake.listeners.message[0](message, sender, resolve); });
    await flush();
    return reply;
  };
  const tabSender = (id, url = SKULL_URL) => ({ tab: { id, windowId: 1 }, url, id: 'ext' });
  const popup = { id: 'ext', url: 'chrome-extension://ext/popup/popup.html' };
  await fire('installed', { reason: 'install' });
  return { ...fake, fire, alarm: (name) => fire('alarm', { name }), send, tabSender, popup };
}

const logHas = (store, text) => (store.log ?? []).some((line) => line.includes(text));

test('signed in: claims games before DLC, and a game\'s free add-ons after it', async () => {
  const lookup = { data: { Catalog: { searchStore: { elements: [
    { title: 'Skull and Bones Deluxe Edition', namespace: 'skullns01', offerType: 'EDITION', catalogNs: { mappings: [{ pageSlug: 'skull-and-bones--deluxe-edition' }] } },
  ] } } } };
  const addons = { data: { Catalog: { searchStore: { elements: [
    { title: 'Skull Bonus Pack', offerType: 'ADD_ON', productSlug: 'skull-and-bones--bonus', categories: [{ path: 'addons/durable' }], price: { totalPrice: { discountPrice: 0, originalPrice: 0 } } },
  ] } } } };
  const t = await boot({ fetchImpl: fakeFetch({ lookup, addons }) });
  assert.equal(t.store.settings.country, 'BR', 'guessed from the time zone');
  assert.ok(t.alarms.has('kick'));
  assert.ok(t.alarms.has('periodic'));

  await t.alarm('kick');
  assert.ok(logHas(t.store, 'feed and store search answered for BR and US'));
  assert.deepEqual(t.store.run.queue.map((q) => q.key), ['p/paid-game', 'p/paid-game--story-dlc']);
  assert.equal(t.created.tabs.at(-1), SKULL_URL);
  assert.equal(t.alarms.get('drop').when, Date.parse('2026-12-17T16:03:00Z'));

  // The Skull and Bones tab: already in the library.
  assert.deepEqual(await t.send({ type: 'hello', login: true }, t.tabSender(100)), { claim: true, job: { key: SKULL, title: 'Skull and Bones Deluxe Edition', kind: 'game' } });
  await t.send({ type: 'result', outcome: 'owned', detail: '' }, t.tabSender(100));
  assert.equal(t.tabs.has(100), false, 'tab closed');
  assert.equal(t.store.records[SKULL].result, 'owned');
  assert.deepEqual(t.store.run.queue.map((q) => q.key), ['p/paid-game', 'p/paid-game--story-dlc', 'p/skull-and-bones--bonus']);

  // The watchdog picks the queue up (the 3 s timer would too).
  await t.alarm('watchdog');
  assert.equal(t.created.tabs.at(-1), 'https://store.epicgames.com/en-US/p/paid-game?lang=en-US');
  const paid = t.tabSender(101, t.created.tabs.at(-1));
  assert.equal((await t.send({ type: 'hello', login: true }, paid)).claim, true);
  await t.send({ type: 'checkoutStarted', loginKnown: true }, paid);
  await t.send({ type: 'result', outcome: 'claimed', detail: 'Get > place order > done (confirmation)' }, paid);
  assert.ok(t.alarms.has('next'), 'a 30-90 s pause after a checkout');
  const pause = t.alarms.get('next').when - Date.now();
  assert.ok(pause >= 30_000 && pause <= 90_000);
  assert.ok(t.notifications.has('claimed:p/paid-game'));

  for (const id of [102, 103]) {
    await t.alarm('next');
    const sender = t.tabSender(id, t.created.tabs.at(-1));
    assert.equal((await t.send({ type: 'hello', login: true }, sender)).claim, true);
    await t.send({ type: 'checkoutStarted', loginKnown: true }, sender);
    await t.send({ type: 'result', outcome: 'claimed', detail: 'done' }, sender);
  }
  assert.equal(t.store.run.active, false);
  assert.equal(t.store.lastRun.claimed, 3);
  assert.deepEqual(t.store.history.map((h) => h.key), ['p/paid-game', 'p/paid-game--story-dlc', 'p/skull-and-bones--bonus']);
  assert.equal(t.tabs.size, 0, 'no tab left behind');
  assert.equal(t.badge.text, '3');

  await t.send({ type: 'popupOpened' }, t.popup);
  assert.equal(t.badge.text, '');
});

test('signed out: one probe tab, a notification, then claiming resumes by itself after you log in', async () => {
  const t = await boot();
  await t.alarm('kick');
  assert.equal(t.created.tabs.length, 1);
  assert.equal((await t.send({ type: 'hello', login: false }, t.tabSender(100))).claim, true);
  await t.send({ type: 'result', outcome: 'signedOut' }, t.tabSender(100));

  assert.equal(t.tabs.size, 0);
  assert.equal(t.store.run.active, false, 'the rest of the queue waits');
  assert.equal(t.created.tabs.length, 1);
  assert.equal(t.store.login.state, false);
  assert.equal(t.store.records[SKULL].lastTry, undefined, 'not counted as an attempt');
  const notice = t.notifications.get('signedOut');
  assert.ok(notice?.requireInteraction);
  assert.match(notice.message, /^Skull and Bones Deluxe Edition, Paid Game On Sale, Paid Game - Story DLC can't be claimed while you're signed out \(free until /);
  assert.equal(t.badge.text, '!');

  // You log in; Epic sends you to the store, whose page reports it.
  assert.equal((await t.send({ type: 'hello', login: true }, t.tabSender(200, 'https://store.epicgames.com/en-US/'))).claim, false);
  assert.equal(t.notifications.has('signedOut'), false);
  assert.ok(t.alarms.has('resume'));
  await t.alarm('resume');
  assert.equal(t.created.tabs.at(-1), SKULL_URL);
});

test('not free in your country: told once, probed once a day, never a failure', async () => {
  const t = await boot({
    settings: { country: 'RU' },
    fetchImpl: fakeFetch({ sales: () => EMPTY_SEARCH }),
  });
  await t.alarm('kick');
  const skull = t.store.catalog.items.find((i) => i.key === SKULL);
  assert.equal(skull.freeHere, false);
  assert.match(t.notifications.get('elsewhere').title, /Free elsewhere, not in Russia/);
  assert.equal(t.created.tabs.at(-1), SKULL_URL, 'the store page has the final word');
  await t.send({ type: 'hello', login: true }, t.tabSender(100));
  await t.send({ type: 'result', outcome: 'notFreeHere', why: 'price', detail: 'buy now' }, t.tabSender(100));
  assert.equal(t.store.records[SKULL].result, 'notFreeHere');
  assert.equal(t.badge.text, '', 'not a problem');

  await t.alarm('periodic');
  assert.equal(t.created.tabs.length, 1, 'not probed again the same day');
  mock.timers.setTime(Date.now() + 25 * 60 * 60_000);
  await t.alarm('periodic');
  assert.equal(t.created.tabs.length, 2, 'probed a day later');
  assert.equal(t.created.notifications.filter((id) => id === 'elsewhere').length, 1, 'told once');
  mock.timers.setTime(START.getTime());
});

test('a claim tab that leaves the store is brought to you, and sent back to the game after the sign-in', async () => {
  const t = await boot({ fetchImpl: fakeFetch({ sales: () => EMPTY_SEARCH }) });
  await t.alarm('kick');
  await t.send({ type: 'hello', login: true }, t.tabSender(100));
  t.tabs.get(100).url = undefined; // Epic's sign-in page: no address readable without "tabs"
  await t.alarm('watchdog');
  assert.ok(t.notifications.has('leftStore:100'));
  assert.ok(t.created.updates.some((u) => u.id === 100 && u.active === true));
  assert.equal(t.store.run.current.leftStore, true);

  const reply = await t.send({ type: 'hello', login: true }, t.tabSender(100, 'https://store.epicgames.com/en-US/'));
  assert.equal(reply.claim, false);
  assert.ok(t.created.updates.some((u) => u.id === 100 && u.url === SKULL_URL));
});

test('a check that reloads itself (seen live: Cloudflare) is announced once', async () => {
  const t = await boot({ fetchImpl: fakeFetch({ sales: () => EMPTY_SEARCH }) });
  await t.alarm('kick');
  for (let load = 0; load < 3; load++) {
    assert.equal((await t.send({ type: 'hello', login: null }, t.tabSender(100))).claim, true, 'each reload carries on with the claim');
    await t.send({ type: 'needsUser', reason: 'securityCheck' }, t.tabSender(100));
  }
  assert.equal(t.created.notifications.filter((id) => id === 'needsUser:100').length, 1);
  assert.equal(t.created.updates.filter((u) => u.id === 100 && u.active).length, 1);
  await t.send({ type: 'needsUser', reason: 'captcha' }, t.tabSender(100));
  assert.equal(t.created.notifications.filter((id) => id === 'needsUser:100').length, 2, 'a captcha after it is news');
});

test('closing a claim tab yourself moves on; foreign senders are refused', async () => {
  const t = await boot({ fetchImpl: fakeFetch({ sales: () => EMPTY_SEARCH }) });
  await t.alarm('kick');
  await t.chrome.tabs.remove(100);
  await flush();
  assert.equal(t.store.records[SKULL].result, 'failed');
  assert.match(t.store.records[SKULL].detail, /closed before it finished/);
  assert.equal(t.store.run.active, false);

  assert.deepEqual(await t.send({ type: 'result', outcome: 'claimed' }, { tab: { id: 5 }, url: 'https://evil.example/' }), { ok: false });
  assert.deepEqual(await t.send({ type: 'checkNow' }, t.tabSender(100)), { ok: false });
});
