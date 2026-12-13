// background.js against a fake chrome.* and a fake fetch: whole checks, from
// the alarm to the last claim tab, without a browser.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const raw = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(raw(name));
const FEEDS = { BR: fixture('feed-2026-12-12-BR.json'), US: fixture('feed-2026-12-12-US.json'), RU: fixture('feed-2026-12-12-RU.json') };
const SALES = fixture('search-answer.json');
const EMPTY_SEARCH = { data: { Catalog: { searchStore: { elements: [], paging: { count: 0, total: 0 } } } } };
const SKULL = 'p/skull-and-bones--deluxe-edition';
const SKULL_URL = `https://store.epicgames.com/en-US/${SKULL}?lang=en-US`;
const START = new Date('2026-12-12T23:00:00Z');

// The other stores, quiet by default: nothing free anywhere but Epic.
const STEAM_EMPTY = { success: 1, results_html: '', total_count: 0 };
const STEAM_GAME = {
  success: 1,
  total_count: 1,
  results_html: '<a href="https://store.steampowered.com/app/555/Test_Game/?snr=1" data-ds-appid="555" class="search_result_row ds_collapse_flag ">'
    + '<img src="https://shared.akamai.steamstatic.com/x.jpg"><span class="title">Steam Test Game</span>'
    + '<div class="discount_block search_discount_block" data-price-final="0" data-bundlediscount="0" data-discount="100"></div></a>',
};
const GOG_NONE = raw('gog-home-2026-12-13.html');
const GOG_GIVEAWAY = raw('gog-home-giveaway-synthetic.html');
const INDIEGALA_NONE = '<html><head><title>Free PC Games | DRM-Free &amp; Steam Freebies - Indiegala</title></head><body></body></html>';
const INDIEGALA_ONE = '<html><title>freebies</title><div class="products-col-inner box-shadow-1 relative"><a class="fit-click" href="https://freebies.indiegala.com/test-freebie" title="Go to Test Freebie page"></a>'
  + '<figure class="product-img"><img data-img-src="https://www.indiegalacdn.com/imgs/devs/freebies/products/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/prodmain/1.png"/></figure>'
  + '<figcaption class="overflow-auto product-title-cont"><div class="left product-title">Test Freebie</div></figcaption></div></html>';
const HUMBLE_NONE = { results: [] };
const HUMBLE_ONE = { results: [{ human_name: 'Humble Test Game', human_url: 'humble-test-game', current_price: { amount: 0, currency: 'USD' }, full_price: { amount: 14.99 }, sale_end: 1797800000 }] };
const XBOX_NONE = '<script>window.__PRELOADED_STATE__ = {"core2":{"channels":{"channelData":{"c":{"type":2,"data":{"products":[]}}}},"products":{"productSummaries":{}}}};</script>';
const XBOX_ONE = raw('xbox-sale-2026-12-13.html');

const QUIET = { steam: [STEAM_EMPTY, STEAM_EMPTY], gog: GOG_NONE, indiegala: INDIEGALA_NONE, humble: HUMBLE_NONE, xbox: XBOX_NONE };

mock.timers.enable({ apis: ['Date'], now: START });

function fakeChrome({ tabAnswers = null } = {}) {
  const store = {};
  const listeners = {};
  const on = (name) => ({ addListener: (fn) => { (listeners[name] ??= []).push(fn); } });
  const alarms = new Map();
  const tabs = new Map();
  const created = { tabs: [], notifications: [], updates: [], tabMessages: [] };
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
      sendMessage: async (id, message) => {
        created.tabMessages.push({ id, message });
        if (!tabAnswers) throw new Error('no content script');
        return tabAnswers(id, message);
      },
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

function fakeFetch({ feeds = FEEDS, sales = () => SALES, lookup = EMPTY_SEARCH, addons = EMPTY_SEARCH, stores = {} } = {}) {
  const s = { ...QUIET, ...stores };
  const json = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data), text: async () => JSON.stringify(data) });
  const page = (html) => ({ ok: true, status: 200, text: async () => html, json: async () => JSON.parse(html) });
  const fail = (status) => ({ ok: false, status, json: async () => ({}), text: async () => '' });
  const answer = (value) => (typeof value === 'function' ? value() : value);
  return async (url, init = {}) => {
    const address = String(url);
    if (address.startsWith('https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions')) {
      return json(feeds[new URL(address).searchParams.get('country')]);
    }
    if (address === 'https://store.epicgames.com/graphql') {
      const body = JSON.parse(init.body);
      if (body.query.includes('onSale: true')) {
        const result = sales(body.variables.country);
        return typeof result === 'number' ? fail(result) : json(result);
      }
      if (body.query.includes('keywords:')) return json(lookup);
      if (body.query.includes('category: "addons"')) return json(addons);
    }
    if (address.startsWith('https://store.steampowered.com/search/results/')) {
      const [games, dlc] = answer(s.steam);
      return json(address.includes('category1=21') ? dlc : games);
    }
    if (address === 'https://www.gog.com/en/') return page(answer(s.gog));
    if (address === 'https://freebies.indiegala.com/') return page(answer(s.indiegala));
    if (address.startsWith('https://www.humblebundle.com/store/api/search')) {
      const result = answer(s.humble);
      return typeof result === 'number' ? fail(result) : json(result);
    }
    if (address.startsWith('https://www.xbox.com/')) return page(answer(s.xbox));
    throw new Error(`unexpected fetch ${address}`);
  };
}

// Everything async in the fakes resolves at once, so a few macrotask turns
// let a whole chain of events finish.
async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
}

let instance = 0;
async function boot({ settings, fetchImpl = fakeFetch(), tabAnswers = null } = {}) {
  const fake = fakeChrome({ tabAnswers });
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
const ONLY = (...ids) => ({ stores: Object.fromEntries(['epic', 'steam', 'gog', 'indiegala', 'humble', 'xbox'].map((id) => [id, ids.includes(id)])) });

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
  assert.ok(logHas(t.store, 'Steam: nothing free · GOG: no giveaway running · IndieGala: nothing free · Humble: nothing free · Xbox: nothing free'));
  assert.deepEqual(t.store.run.queue.map((q) => q.key), ['p/paid-game', 'p/paid-game--story-dlc']);
  assert.equal(t.created.tabs.at(-1), SKULL_URL);
  assert.equal(t.alarms.get('drop').when, Date.parse('2026-12-17T16:03:00Z'));

  // The Skull and Bones tab: already in the library.
  assert.deepEqual(await t.send({ type: 'hello', login: true }, t.tabSender(100)), {
    claim: true, job: { key: SKULL, store: 'epic', title: 'Skull and Bones Deluxe Edition', kind: 'game', appId: null, productId: null },
  });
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
  assert.equal(t.notifications.get('claimed:p/paid-game').title, 'Claimed on Epic Games');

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

test('signed out of Epic: one probe tab, a notification, then claiming resumes by itself after you log in', async () => {
  const t = await boot();
  await t.alarm('kick');
  assert.equal(t.created.tabs.length, 1);
  assert.equal((await t.send({ type: 'hello', login: false }, t.tabSender(100))).claim, true);
  await t.send({ type: 'result', outcome: 'signedOut' }, t.tabSender(100));

  assert.equal(t.tabs.size, 0);
  assert.equal(t.store.run.active, false, 'the rest of Epic\'s queue waits');
  assert.equal(t.created.tabs.length, 1);
  assert.equal(t.store.login.epic.state, false);
  assert.equal(t.store.records[SKULL].lastTry, undefined, 'not counted as an attempt');
  const notice = t.notifications.get('signedOut:epic');
  assert.ok(notice?.requireInteraction);
  assert.equal(notice.title, 'Log in to Epic Games to claim free games');
  assert.match(notice.message, /^Skull and Bones Deluxe Edition, Paid Game On Sale, Paid Game - Story DLC can't be claimed while you're signed out \(free until /);
  assert.equal(t.badge.text, '!');

  // You log in; Epic sends you to the store, whose page reports it.
  assert.equal((await t.send({ type: 'hello', login: true }, t.tabSender(200, 'https://store.epicgames.com/en-US/'))).claim, false);
  assert.equal(t.notifications.has('signedOut:epic'), false);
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
  assert.equal(t.notifications.get('leftStore:100').title, 'Epic Games wants you to sign in');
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

test('Steam, GOG and IndieGala: claimed in order; signed out of GOG holds only GOG; logging in resumes', async () => {
  const t = await boot({
    settings: { ...ONLY('steam', 'gog', 'indiegala'), claimDlc: false },
    fetchImpl: fakeFetch({ stores: { steam: [STEAM_GAME, fixture('steam-search-dlc-2026-12-13.json')], gog: GOG_GIVEAWAY, indiegala: INDIEGALA_ONE } }),
  });
  await t.alarm('kick');
  assert.ok(logHas(t.store, 'Steam: 1 game + 4 DLC · GOG: 1 game · IndieGala: 1 game'));
  assert.equal(t.created.tabs.at(-1), 'https://store.steampowered.com/app/555/');
  assert.deepEqual(t.store.run.queue.map((q) => q.key), ['gog:test_giveaway_game', 'indiegala:test-freebie'], 'DLC claiming is off');

  // Steam: a game page answers; a page of another store can't speak for it.
  const steam = t.tabSender(100, 'https://store.steampowered.com/app/555/');
  assert.deepEqual(await t.send({ type: 'result', outcome: 'claimed' }, t.tabSender(100, 'https://www.gog.com/en/')), { ok: false });
  assert.deepEqual(await t.send({ type: 'hello', login: true }, steam), {
    claim: true, job: { key: 'steam:app/555', store: 'steam', title: 'Steam Test Game', kind: 'game', appId: 555, productId: null },
  });
  await t.send({ type: 'result', outcome: 'claimed', detail: 'Add to Account > in your library' }, steam);
  assert.equal(t.notifications.get('claimed:steam:app/555').title, 'Claimed on Steam');
  assert.equal(t.alarms.has('next'), false, 'a short pause, not an alarm');

  await t.alarm('watchdog');
  assert.equal(t.created.tabs.at(-1), 'https://www.gog.com/en/');
  const gog = t.tabSender(101, 'https://www.gog.com/en/');
  assert.equal((await t.send({ type: 'hello', login: false }, gog)).claim, true);
  await t.send({ type: 'result', outcome: 'signedOut' }, gog);
  assert.equal(t.store.login.gog.state, false);
  assert.equal(t.notifications.get('signedOut:gog').title, 'Log in to GOG to claim free games');
  assert.equal(t.store.run.active, true, 'IndieGala still goes ahead');

  await t.alarm('watchdog');
  assert.equal(t.created.tabs.at(-1), 'https://freebies.indiegala.com/test-freebie');
  const gala = t.tabSender(102, 'https://freebies.indiegala.com/test-freebie');
  const reply = await t.send({ type: 'hello', login: true }, gala);
  assert.equal(reply.job.productId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  await t.send({ type: 'result', outcome: 'claimed' }, gala);
  await t.alarm('watchdog');
  assert.equal(t.store.run.active, false);
  assert.equal(t.store.lastRun.claimed, 2);
  assert.deepEqual(t.store.history.map((h) => [h.store, h.key]), [['steam', 'steam:app/555'], ['indiegala', 'indiegala:test-freebie']]);
  assert.equal(t.badge.text, '!', 'GOG waits for you');
  assert.match(t.badge.title, /log in to GOG/);

  // You sign in on GOG: its page says so, and claiming resumes.
  await t.send({ type: 'hello', login: true }, t.tabSender(300, 'https://www.gog.com/en/account'));
  assert.ok(t.alarms.has('resume'));
  assert.equal(t.notifications.has('signedOut:gog'), false);
  await t.alarm('resume');
  assert.equal(t.created.tabs.at(-1), 'https://www.gog.com/en/');
});

test('Humble and Xbox: found and told once, never opened; "I claimed it" records it', async () => {
  const t = await boot({
    settings: ONLY('humble', 'xbox'),
    fetchImpl: fakeFetch({ stores: { humble: HUMBLE_ONE, xbox: XBOX_ONE } }),
  });
  await t.alarm('kick');
  assert.equal(t.created.tabs.length, 0, 'no claim tab for stores you claim yourself');
  assert.equal(t.notifications.get('manual:humble:humble-test-game').title, 'Free on Humble: Humble Test Game');
  assert.equal(t.notifications.get('manual:xbox:9TESTFREE001').title, 'Free on Xbox: Test Free Xbox Game');
  const xbox = t.store.catalog.items.find((i) => i.key === 'xbox:9TESTFREE001');
  assert.equal(xbox.url, 'https://www.xbox.com/pt-BR/games/store/test-free-xbox-game/9TESTFREE001');

  await t.alarm('periodic');
  assert.equal(t.created.notifications.filter((id) => id.startsWith('manual:')).length, 2, 'told once');

  assert.deepEqual(await t.send({ type: 'markDone', key: 'humble:humble-test-game' }, t.popup), { ok: true });
  assert.equal(t.store.records['humble:humble-test-game'].result, 'claimed');
  assert.deepEqual(t.store.history.map((h) => [h.key, h.byYou]), [['humble:humble-test-game', true]]);
  assert.deepEqual(await t.send({ type: 'claimKey', key: 'xbox:9TESTFREE001' }, t.popup), { ok: false, error: 'not an item the extension claims' });

  await t.fire('notificationClicked', 'manual:xbox:9TESTFREE001');
  assert.equal(t.created.tabs.at(-1), 'https://www.xbox.com/pt-BR/games/store/test-free-xbox-game/9TESTFREE001');
});

test("Epic's store search refused (403): asked again from inside an Epic page", async () => {
  const tabAnswers = async (id, message) => {
    assert.equal(message.type, 'proxyFetch');
    assert.equal(message.url, 'https://store.epicgames.com/graphql');
    assert.equal(message.init.method, 'POST');
    return { status: 200, body: JSON.stringify(SALES) };
  };
  const t = await boot({ settings: ONLY('epic'), fetchImpl: fakeFetch({ sales: () => 403 }), tabAnswers });
  void t.alarm('kick');
  await flush();
  assert.equal(t.created.tabs[0], 'https://store.epicgames.com/en-US/', 'one Epic page for both countries');
  // That page's content script says hello: the background asks through it.
  assert.deepEqual(await t.send({ type: 'hello', login: true }, t.tabSender(100, 'https://store.epicgames.com/en-US/')), { claim: false });
  await flush();
  assert.equal(t.created.tabMessages.length, 2, 'BR and US');
  assert.equal(t.tabs.has(100), false, 'the page is closed after');
  assert.ok(logHas(t.store, 'feed and store search answered for BR and US (the store search from inside an Epic page)'));
  assert.ok(t.store.catalog.items.some((i) => i.key === 'p/paid-game'), 'the sale items are in');
  assert.equal(t.created.tabs.at(-1), SKULL_URL, 'and claiming starts');
});

test('a store that does not answer keeps what the last list had for it; none answering retries in 30 min', async () => {
  let galaDown = false;
  let steamDown = false;
  const t = await boot({
    settings: ONLY('indiegala', 'steam'),
    fetchImpl: fakeFetch({ stores: {
      indiegala: () => { if (galaDown) throw new Error('offline'); return INDIEGALA_ONE; },
      steam: () => { if (steamDown) throw new Error('offline'); return [STEAM_EMPTY, STEAM_EMPTY]; },
    } }),
  });
  await t.alarm('kick');
  const gala = t.tabSender(100, 'https://freebies.indiegala.com/test-freebie');
  await t.send({ type: 'hello', login: true }, gala);
  await t.send({ type: 'result', outcome: 'claimed' }, gala);
  await t.alarm('watchdog');
  assert.equal(t.store.run.active, false);

  galaDown = true;
  await t.alarm('periodic');
  assert.ok(t.store.catalog.items.some((i) => i.key === 'indiegala:test-freebie'), 'kept from the last list');
  assert.match(t.store.catalog.failures.join(), /IndieGala: offline/);
  assert.ok(logHas(t.store, "IndieGala: didn't answer (kept 1 from the last list)"));
  assert.equal(t.alarms.has('retry'), false);

  steamDown = true;
  await t.alarm('periodic');
  assert.equal(t.alarms.has('retry'), true, 'no store answered: tried again in 30 min');
});
