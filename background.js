// Free Game Grabber: background service worker (ES module).
//
// Event-driven: every step of a check is an alarm or a message, and all state
// is in chrome.storage.local, so Chrome stopping this worker (it does after
// ~30 s idle) loses nothing. Claim tabs open one at a time, in the background.
//
// Stores: Epic, Steam, GOG and IndieGala are claimed in background tabs; Humble
// and Xbox are found and you're told (see lib/stores.js for why).

import { claimUrl, fetchFeed } from './lib/feed.js';
import { pageKeyFor } from './lib/pages.js';
import { fetchFreeAddons, fetchFreeSales } from './lib/search.js';
import { appUrl as steamAppUrl, fetchSteamFree } from './lib/steam.js';
import { HOME_URL as GOG_HOME, fetchGogGiveaway } from './lib/gog.js';
import { fetchIndieGalaFreebies } from './lib/indiegala.js';
import { fetchHumbleFree } from './lib/humble.js';
import { fetchXboxFree } from './lib/xbox.js';
import { STORES, STORE_ORDER, isClaimableKey, kindWord, storeName, storeOfKey, storeOfUrl } from './lib/stores.js';
import {
  DONE, badgeFor, countryName, elsewhereToNotify, guessCountry, limitSignedOut, manualToNotify, mergeCatalog,
  needsDropRecheck, nextDropAt, pickToClaim, problemItems, randomPauseMs, signedOutNotice, signedOutStores, slimItem,
  storeItems, storeOf, waitingItems,
} from './lib/policy.js';
import { addLog, getSettings, load, sanitizeSettings, save } from './lib/state.js';

const BASE_COUNTRY = 'US';
const TAB_MAX_MS = 15 * 60_000;
const TAB_MAX_WITH_USER_MS = 20 * 60_000;
const RUN_STALE_MS = 2 * 60 * 60_000;
const FAIL_RENOTIFY_MS = 24 * 60 * 60_000;
const FETCH_TAB_WAIT_MS = 45_000;
const HISTORY_MAX = 500;
const OUTCOMES = new Set(['claimed', 'owned', 'signedOut', 'notFreeHere', 'needsBaseGame', 'userTimeout', 'stalled', 'failed']);
const CONTENT_MESSAGES = new Set(['hello', 'needsUser', 'checkoutStarted', 'result']);
const REASONS = {
  periodic: 'scheduled check', kick: 'start-up check', drop: 'Epic drop check', dropRecheck: 'Epic drop re-check',
  retry: 'retry (no store answered)', resume: 'signed in again', rerun: 'follow-up check', manual: 'Check & claim now',
  retryKey: 'Retry', thisTab: 'Claim the game in this tab', settings: 'settings changed',
};
const EPIC_SOURCES = {
  hereFeed: 'feed (your country)', hereSales: 'store search (your country)',
  baseFeed: 'feed (US)', baseSales: 'store search (US)',
};

const nowIso = () => new Date().toISOString();
const clip = (text, max = 160) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const idleRun = () => ({ active: false, queue: [], current: null, claimed: [] });
const formatWhen = (iso) => new Date(iso).toLocaleString(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const listNames = (items, max = 3) => items.slice(0, max).map((i) => i.title).join(', ')
  + (items.length > max ? ` and ${items.length - max} more` : '');

// Serializes read-modify-write of storage inside this worker. A locked
// function must not call another locked function.
let chain = Promise.resolve();
function locked(fn) {
  const result = chain.then(fn, fn);
  chain = result.catch(() => {});
  return result;
}

function logError(where) {
  return (error) => {
    console.error(`[free-game-grabber] ${where}:`, error);
    void addLog(`error (${where}): ${clip(error?.message ?? error)}`);
  };
}

// Per-store sign-in, as { epic: true, steam: false, ... } (unknown stores absent).
function loginStates(login) {
  const out = {};
  for (const id of STORE_ORDER) {
    const state = login?.[id]?.state;
    if (state === true || state === false) out[id] = state;
  }
  return out;
}

// ---------- listeners (registered synchronously, as MV3 requires) ----------

chrome.runtime.onInstalled.addListener((details) => { onInstalled(details).catch(logError('install')); });
chrome.runtime.onStartup.addListener(() => { onStartup().catch(logError('startup')); });
chrome.alarms.onAlarm.addListener((alarm) => { onAlarm(alarm).catch(logError(`alarm ${alarm.name}`)); });
chrome.tabs.onRemoved.addListener((tabId) => { onTabRemoved(tabId).catch(logError('tab closed')); });
chrome.notifications.onClicked.addListener((id) => { onNotificationClicked(id).catch(logError('notification')); });
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse, (error) => {
    logError(`message ${message?.type}`)(error);
    sendResponse({ ok: false, error: String(error?.message ?? error) });
  });
  return true;
});

// ---------- lifecycle ----------

async function onInstalled(details) {
  const settings = await getSettings();
  if (!settings.country) {
    settings.country = guessCountry(Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language);
    await save({ settings });
    await addLog(`country set to ${countryName(settings.country)} (${settings.country}), guessed from your time zone; change it in Settings if your accounts are elsewhere`);
  }
  await resetRun(`extension ${details.reason}`);
  await ensurePeriodicAlarm(settings);
  await chrome.alarms.create('kick', { delayInMinutes: 0.5 });
  await refreshBadge();
}

async function onStartup() {
  await resetRun('Chrome started');
  await ensurePeriodicAlarm(await getSettings());
  await chrome.alarms.create('kick', { delayInMinutes: 2 });
  await refreshBadge();
}

async function resetRun(why) {
  await locked(async () => {
    const { run } = await load('run');
    if (run?.active) await addLog(`unfinished check dropped (${why})`);
    await save({ run: idleRun(), leftOpen: {} });
  });
  await chrome.alarms.clear('watchdog');
  await chrome.alarms.clear('next');
}

async function ensurePeriodicAlarm(settings) {
  const minutes = settings.intervalHours * 60;
  const existing = await chrome.alarms.get('periodic');
  if (!existing || existing.periodInMinutes !== minutes) {
    await chrome.alarms.create('periodic', { delayInMinutes: minutes, periodInMinutes: minutes });
  }
}

async function onAlarm(alarm) {
  switch (alarm.name) {
    case 'periodic': case 'kick': case 'drop': case 'dropRecheck': case 'retry': case 'resume': case 'rerun':
      await startRun(alarm.name);
      return;
    case 'next':
      await openNext();
      return;
    case 'watchdog':
      await watchdog();
      return;
    default:
  }
}

// ---------- a check: list what's free everywhere, then claim one tab at a time ----------

async function startRun(reason, { manual = false, onlyKeys = null, extraItems = [] } = {}) {
  const label = REASONS[reason] ?? reason;
  const begin = await locked(async () => {
    const { run, catalog } = await load(['run', 'catalog']);
    if (run?.active && Date.now() - Date.parse(run.startedAt) < RUN_STALE_MS) {
      if (!manual || (!onlyKeys && !extraItems.length)) {
        // Asked again meanwhile (a drop, say): one more check once this ends.
        if (!run.rerun) {
          run.rerun = true;
          await save({ run });
        }
        return 'busy';
      }
      // A pick while a check runs joins its queue.
      const picks = [...extraItems, ...(catalog?.items ?? []).filter((i) => onlyKeys?.includes(i.key))];
      const have = new Set([run.current?.key, ...run.queue.map((q) => q.key)]);
      for (const item of picks) if (!have.has(item.key)) run.queue.push(slimItem(item));
      await save({ run });
      return 'joined';
    }
    await save({ run: { ...idleRun(), active: true, reason, manual, startedAt: nowIso() } });
    return 'started';
  });
  if (begin === 'joined') {
    await addLog(`${label}: added to the check that's running`);
    return begin;
  }
  if (begin === 'busy') {
    await addLog(`${label}: a check is already running, so another follows it`);
    return begin;
  }

  await chrome.alarms.create('watchdog', { periodInMinutes: 1 });
  await refreshBadge();
  let catalog;
  try {
    catalog = await refreshCatalog(label);
  } catch (error) {
    await addLog(`no store answered (${clip(error?.message ?? error)}); trying again in 30 min`);
    await chrome.alarms.create('retry', { delayInMinutes: 30 });
    await finishRun('no store answered');
    return 'unreachable';
  }
  const settings = await getSettings();
  const titles = await locked(async () => {
    const { run, records = {}, leftOpen = {}, login } = await load(['run', 'records', 'leftOpen', 'login']);
    if (!run?.active) return [];
    const claiming = settings.auto || manual;
    const picked = claiming
      ? limitSignedOut(pickToClaim({
        items: catalog.items, records, now: new Date(), manual, onlyKeys, stores: settings.stores,
        claimDlc: settings.claimDlc, openKeys: new Set(Object.values(leftOpen)),
      }), loginStates(login))
      : [];
    const extra = extraItems.filter((item) => !picked.some((p) => p.key === item.key));
    run.queue = [...extra, ...picked].map(slimItem);
    await save({ run });
    if (!claiming) await addLog('auto-claim is off, so this check only listed the games');
    return run.queue.map((q) => `${q.title} (${STORES[q.store]?.short ?? q.store})`);
  });
  if (titles.length) await addLog(`to claim: ${titles.join(', ')}`);
  await notifyElsewhere(catalog, settings);
  await notifyManual(catalog, settings);
  await scheduleDropAlarms(catalog);
  await openNext();
  return 'started';
}

// Asks every store that's on, stores the merged list, and logs one line per
// store. A store that doesn't answer keeps what the last list had for it;
// this throws only when none answered.
async function refreshCatalog(label = 'check') {
  const settings = await getSettings();
  const country = settings.country || BASE_COUNTRY;
  const now = new Date();
  const { catalog: previous } = await load('catalog');
  const enabled = STORE_ORDER.filter((id) => settings.stores[id]);
  const settled = await Promise.allSettled(enabled.map((id) => discover(id, country, now)));
  const items = [];
  const failures = [];
  const lines = [];
  const status = {};
  enabled.forEach((id, index) => {
    const outcome = settled[index];
    const short = STORES[id].short;
    if (outcome.status === 'fulfilled') {
      items.push(...outcome.value.items);
      failures.push(...outcome.value.failures);
      status[id] = { ok: true, at: now.toISOString() };
      lines.push(`${short}: ${outcome.value.summary}`);
      return;
    }
    const reason = clip(outcome.reason?.message ?? outcome.reason, 140);
    const kept = (previous?.items ?? []).filter((i) => storeOf(i) === id && i.status === 'current');
    items.push(...kept);
    failures.push(`${short}: ${reason}`);
    status[id] = { ok: false, at: now.toISOString(), error: reason };
    lines.push(`${short}: didn't answer${kept.length ? ` (kept ${kept.length} from the last list)` : ''}`);
  });
  if (enabled.length && settled.every((s) => s.status === 'rejected')) throw new Error(failures.join('; '));
  const catalog = { fetchedAt: now.toISOString(), country, items, failures, status };
  await save({ catalog });
  await addLog(`${label}: ${lines.join(' · ')}${failures.length ? ` · problems: ${failures.join('; ')}` : ''}`);
  return catalog;
}

// One store's free items: { items, failures, summary }.
async function discover(id, country, now) {
  switch (id) {
    case 'epic': return discoverEpic(country, now);
    case 'steam': return summarized(await fetchSteamFree(country));
    case 'gog': return summarized(await fetchGogGiveaway({ now }), 'no giveaway running');
    case 'indiegala': return summarized(await fetchIndieGalaFreebies());
    case 'humble': return summarized(await withTabFallback('humble', (fetchImpl) => fetchHumbleFree({ fetchImpl, now })));
    case 'xbox': return summarized(await fetchXboxFree(country, { now }));
    default: throw new Error(`unknown store ${id}`);
  }
}

function summarized(list, none = 'nothing free') {
  const items = storeItems(list);
  if (!items.length) return { items, failures: [], summary: none };
  const dlc = items.filter((i) => i.kind === 'dlc').length;
  const games = items.length - dlc;
  const parts = [];
  if (games) parts.push(`${games} ${games === 1 ? 'game' : 'games'}`);
  if (dlc) parts.push(`${dlc} DLC`);
  return { items, failures: [], summary: parts.join(' + ') };
}

// Epic: the feed and the store search, for your country and the US.
async function discoverEpic(country, now) {
  const tab = lazyStoreTab('epic');
  const sales = async (c) => {
    try {
      return await fetchFreeSales(c, { now });
    } catch (error) {
      if (error?.status !== 403) throw error;
      return fetchFreeSales(c, { now, fetchImpl: tab.fetch });
    }
  };
  const jobs = [['hereFeed', fetchFeed(country, { now })], ['hereSales', sales(country)]];
  if (country !== BASE_COUNTRY) {
    jobs.push(['baseFeed', fetchFeed(BASE_COUNTRY, { now })], ['baseSales', sales(BASE_COUNTRY)]);
  }
  let settled;
  try {
    settled = await Promise.allSettled(jobs.map(([, promise]) => promise));
  } finally {
    await tab.close();
  }
  const got = {};
  const failures = [];
  jobs.forEach(([name], index) => {
    const outcome = settled[index];
    if (outcome.status === 'fulfilled') {
      got[name] = outcome.value;
    } else {
      got[name] = null;
      failures.push(`Epic ${EPIC_SOURCES[name]}: ${clip(outcome.reason?.message ?? outcome.reason, 100)}`);
    }
  });
  if (!got.hereFeed && !got.baseFeed) throw new Error(failures.join('; '));

  const { addonsFound = {} } = await load('addonsFound');
  const addons = Object.values(addonsFound).flatMap((entry) => entry.items ?? []);
  const items = mergeCatalog({
    here: { feed: got.hereFeed, sales: got.hereSales },
    base: country === BASE_COUNTRY ? null : { feed: got.baseFeed, sales: got.baseSales },
    addons,
  });
  const current = items.filter((i) => i.status === 'current');
  const forYou = current.filter((i) => i.freeHere !== false);
  const asked = country === BASE_COUNTRY ? country : `${country} and US`;
  const viaTab = tab.used ? ' (the store search from inside an Epic page)' : '';
  const summary = [
    `${forYou.length} free for you (${forYou.filter((i) => i.kind === 'dlc').length} DLC)`,
    `${current.length - forYou.length} free elsewhere only`,
    `${items.filter((i) => i.status === 'upcoming').length} coming`,
  ].join(', ') + (failures.length ? '' : `; feed and store search answered for ${asked}${viaTab}`);
  return { items, failures, summary };
}

// A store whose list sits behind Cloudflare: asked directly first, and on a
// 403 asked again from inside a tab of that store, where the request goes out
// as the page's own (with the page's cookies, Cloudflare's included).
async function withTabFallback(store, run) {
  try {
    return await run(fetch);
  } catch (error) {
    if (error?.status !== 403) throw error;
    const tab = lazyStoreTab(store);
    try {
      return await run(tab.fetch);
    } catch (again) {
      throw new Error(`${again?.message ?? again} (asked directly and from inside an open ${storeName(store)} page)`);
    } finally {
      await tab.close();
    }
  }
}

// Opens the store tab on first use only, and closes it after.
function lazyStoreTab(store) {
  let session = null;
  const handle = {
    used: false,
    fetch: async (url, init) => {
      handle.used = true;
      session ??= openFetchTab(store);
      const tab = await session;
      return tab.fetch(url, init);
    },
    close: async () => {
      if (!session) return;
      try {
        const tab = await session;
        await tab.close();
      } catch {
        // it never opened
      }
    },
  };
  return handle;
}

const fetchTabs = new Map(); // tabId -> { store, ready }

async function openFetchTab(store) {
  const name = storeName(store);
  const tabId = await openBackgroundTab(STORES[store].home);
  let ready;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  fetchTabs.set(tabId, { store, ready });
  // Extension calls keep this worker awake while the tab loads.
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo?.().catch?.(() => {}); }, 15_000);
  const close = async () => {
    clearInterval(keepAlive);
    fetchTabs.delete(tabId);
    await closeTab(tabId);
  };
  let timer;
  try {
    await Promise.race([
      readyPromise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the ${name} page didn't open past its security check within ${FETCH_TAB_WAIT_MS / 1000} s`)), FETCH_TAB_WAIT_MS);
      }),
    ]);
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  await addLog(`${name}: the direct request was refused; asked again from inside an open ${name} page`);
  return {
    tabId,
    close,
    fetch: async (url, init = {}) => {
      const reply = await chrome.tabs.sendMessage(tabId, {
        type: 'proxyFetch',
        url: String(url),
        init: { method: init.method ?? 'GET', headers: init.headers ?? {}, body: typeof init.body === 'string' ? init.body : undefined },
      });
      if (!reply || typeof reply.status !== 'number') throw new Error(`the ${name} tab didn't answer`);
      const body = String(reply.body ?? '');
      return {
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        json: async () => JSON.parse(body),
        text: async () => body,
      };
    },
  };
}

function claimUrlFor(job) {
  switch (job.store) {
    case 'steam': return steamAppUrl(job.appId ?? String(job.key).split('/')[1]);
    case 'gog': return GOG_HOME;
    case 'indiegala': return job.url;
    default: return claimUrl(job.key);
  }
}

async function openNext() {
  const job = await locked(async () => {
    const { run } = await load('run');
    if (!run?.active || run.current) return null;
    const next = run.queue.shift();
    if (!next) return 'empty';
    run.current = {
      ...next, tabId: null, openedAt: nowIso(), hellos: 0, landedKey: null,
      checkoutStarted: false, needsUser: null, leftStore: false,
    };
    await save({ run });
    return run.current;
  });
  if (job === null) return;
  if (job === 'empty') {
    await finishRun();
    return;
  }
  let tabId;
  try {
    tabId = await openBackgroundTab(claimUrlFor(job));
  } catch (error) {
    await addLog(`${job.title}: couldn't open a tab (${clip(error?.message ?? error)})`);
    await locked(async () => {
      const { run } = await load('run');
      if (run?.current?.key === job.key && run.current.tabId == null) {
        run.current = null;
        await save({ run });
      }
    });
    await scheduleNext(0);
    return;
  }
  const kept = await locked(async () => {
    const { run, records = {} } = await load(['run', 'records']);
    if (!run?.active || run.current?.key !== job.key) return false;
    run.current.tabId = tabId;
    const record = records[job.key] ?? {};
    records[job.key] = { ...record, store: job.store, title: job.title, kind: job.kind, lastTry: nowIso(), tries: (record.tries ?? 0) + 1 };
    await save({ run, records });
    return true;
  });
  if (!kept) {
    await closeTab(tabId);
    return;
  }
  await addLog(`${job.title} (${storeName(job.store)}): claim tab opened`);
}

async function openBackgroundTab(url) {
  try {
    const tab = await chrome.tabs.create({ url, active: false });
    return tab.id;
  } catch {
    // No browser window to put it in: a minimized one.
    const win = await chrome.windows.create({ url, focused: false, state: 'minimized' });
    return win.tabs[0].id;
  }
}

// A pause before the next claim tab: an alarm for long ones (Epic's 30-90 s
// after a checkout), a timer for short ones (the watchdog covers a stopped worker).
async function scheduleNext(pauseMs) {
  const { run } = await load('run');
  if (!run?.active || run.current) return;
  if (!run.queue.length) {
    await finishRun();
    return;
  }
  if (pauseMs >= 30_000) {
    await chrome.alarms.create('next', { when: Date.now() + pauseMs });
    await addLog(`next claim in ${Math.round(pauseMs / 1000)} s`);
    return;
  }
  setTimeout(() => { openNext().catch(logError('next claim')); }, Math.max(pauseMs, 3000));
}

async function finishRun(note = null) {
  const summary = await locked(async () => {
    const { run } = await load('run');
    if (!run?.active) return null;
    const done = { at: nowIso(), reason: run.reason, claimed: run.claimed?.length ?? 0, note };
    await save({ run: idleRun(), lastRun: done });
    return { ...done, rerun: Boolean(run.rerun) };
  });
  await chrome.alarms.clear('watchdog');
  await chrome.alarms.clear('next');
  if (summary) await addLog(`check finished: ${summary.claimed} claimed${note ? ` (${note})` : ''}`);
  if (summary?.rerun) await chrome.alarms.create('rerun', { delayInMinutes: 0.5 });
  await refreshBadge();
}

// Every minute while a check runs: a claim tab that left its store, went
// quiet, or vanished; a queue nobody picked up.
async function watchdog() {
  const { run } = await load('run');
  if (!run?.active) {
    await chrome.alarms.clear('watchdog');
    return;
  }
  if (Date.now() - Date.parse(run.startedAt) > RUN_STALE_MS) {
    await addLog('a check ran for over 2 hours, so it was reset');
    await finishRun('reset after 2 h');
    return;
  }
  const current = run.current;
  if (!current) {
    if (!(await chrome.alarms.get('next'))) await openNext();
    return;
  }
  const age = Date.now() - Date.parse(current.openedAt);
  if (current.tabId == null) {
    if (age > 2 * 60_000) {
      await locked(async () => {
        const st = await load('run');
        if (st.run?.current?.key === current.key && st.run.current.tabId == null) {
          st.run.current = null;
          await save({ run: st.run });
        }
      });
      await addLog(`${current.title}: the claim tab never opened`);
      await scheduleNext(0);
    }
    return;
  }
  let tab = null;
  try {
    tab = await chrome.tabs.get(current.tabId);
  } catch {
    tab = null;
  }
  if (!tab) {
    await onTabRemoved(current.tabId);
    return;
  }
  // Without the "tabs" permission a tab's address is readable only on the
  // stores' own sites, so an unreadable one has left them: in practice, a
  // sign-in page (Epic's and GOG's are on other hosts).
  const url = tab.url || tab.pendingUrl || '';
  let leftStore = current.leftStore;
  if (storeOfUrl(url) !== current.store && !current.leftStore) {
    leftStore = true;
    await locked(async () => {
      const st = await load('run');
      if (st.run?.current?.tabId === current.tabId) {
        st.run.current.leftStore = true;
        await save({ run: st.run });
      }
    });
    const name = storeName(current.store);
    await focusTab(current.tabId, tab.windowId, false);
    await notify(`leftStore:${current.tabId}`, `${name} wants you to sign in`,
      `The claim tab for ${current.title} left the store (usually for ${name}'s sign-in page). Sign in there and the claim carries on.`, true);
    await addLog(`${current.title}: the claim tab left ${name}'s store (sign-in page?)`);
  }
  const waitingForYou = Boolean(current.needsUser || leftStore);
  const cap = waitingForYou ? TAB_MAX_WITH_USER_MS : TAB_MAX_MS;
  if (age > cap) {
    const keep = Boolean(current.checkoutStarted || waitingForYou);
    await applyOutcome(current.tabId, keep ? 'stalled' : 'failed',
      { detail: `no answer from the claim tab after ${Math.round(cap / 60_000)} min`, keepTab: keep });
  }
}

// ---------- messages ----------

async function handleMessage(message, sender) {
  const type = message?.type;
  if (CONTENT_MESSAGES.has(type)) {
    const store = sender.tab ? storeOfUrl(String(sender.url ?? '')) : null;
    if (!store) return { ok: false };
    if (type === 'hello') return onHello(message, sender, store);
    if (type === 'needsUser') return onNeedsUser(message, sender, store);
    if (type === 'checkoutStarted') return onCheckoutStarted(message, sender, store);
    return applyOutcome(sender.tab.id, message.outcome, { detail: message.detail, why: message.why, store });
  }
  // Everything else comes from the extension's own pages only (the popup).
  if (sender.id !== chrome.runtime.id || !String(sender.url ?? '').startsWith(chrome.runtime.getURL(''))) return { ok: false };
  switch (type) {
    case 'getState':
      return popupState();
    case 'popupOpened':
      await save({ newClaims: 0 });
      await refreshBadge();
      return { ok: true };
    case 'checkNow':
      startRun('manual', { manual: true }).catch(logError('check now'));
      return { ok: true };
    case 'claimKey': {
      const key = String(message.key ?? '');
      if (!isClaimableKey(key) || STORES[storeOfKey(key)].claim !== 'auto') return { ok: false, error: 'not an item the extension claims' };
      startRun('retryKey', { manual: true, onlyKeys: [key] }).catch(logError('retry'));
      return { ok: true };
    }
    case 'markDone':
      return markDone(String(message.key ?? ''));
    case 'claimActiveTab':
      return claimActiveTab();
    case 'openLogin': {
      const store = STORES[message.store] ? message.store : 'epic';
      await openLoginTab(store);
      return { ok: true };
    }
    case 'saveSettings':
      return saveSettings(message.settings);
    default:
      return { ok: false, error: `unknown message ${type}` };
  }
}

// Every store page says whether you're signed in; a claim tab also learns
// it's one (by tab id), so a page that reloads carries on with the claim.
async function onHello(message, sender, store) {
  const tabId = sender.tab.id;
  await recordLogin(store, message.login);
  const fetchTab = fetchTabs.get(tabId);
  if (fetchTab) {
    // Cloudflare's check first: its page reloads into the store's once it
    // passes, and that one says hello again.
    if (!message.cloudflare) fetchTab.ready();
    return { claim: false };
  }
  const reply = await locked(async () => {
    const { run } = await load('run');
    const current = run?.active ? run.current : null;
    if (!current || current.store !== store) return { claim: false };
    const pageKey = pageKeyFor(store, sender.url, current);
    const isClaimTab = current.tabId === tabId || (current.tabId == null && pageKey === current.key);
    if (!isClaimTab) return { claim: false };
    current.tabId = tabId;
    current.hellos = (current.hellos ?? 0) + 1;
    let answer;
    if (!pageKey && (current.hellos > 1 || current.leftStore)) {
      // Back on the store after a sign-in, but not on the item's page.
      answer = { claim: false, goto: claimUrlFor(current) };
    } else if (pageKey && current.landedKey && pageKey !== current.landedKey && pageKey !== current.key) {
      answer = { claim: false }; // you took the tab to another page
    } else {
      current.landedKey = current.landedKey ?? pageKey;
      answer = {
        claim: true,
        job: {
          key: current.key, store: current.store, title: current.title, kind: current.kind,
          appId: current.appId ?? null, productId: current.productId ?? null,
        },
      };
    }
    await save({ run });
    return answer;
  });
  if (reply.goto) {
    await chrome.tabs.update(tabId, { url: reply.goto }).catch(() => {});
    return { claim: false };
  }
  return reply;
}

async function recordLogin(store, value) {
  if (!STORES[store] || STORES[store].claim !== 'auto' || (value !== true && value !== false)) return;
  const change = await locked(async () => {
    const { login: stored } = await load('login');
    const login = { ...(stored ?? {}) };
    const previous = login[store]?.state ?? null;
    const stale = !login[store]?.at || Date.now() - Date.parse(login[store].at) > 60 * 60_000;
    if (previous === value && !stale) return null;
    login[store] = { state: value, at: nowIso() };
    await save({ login });
    return previous === value ? null : { previous, value };
  });
  if (!change) return;
  const name = storeName(store);
  if (change.value === false) {
    await addLog(`${name}: signed out`);
    await refreshBadge();
    return;
  }
  await addLog(`${name}: signed in`);
  await chrome.notifications.clear(`signedOut:${store}`);
  await locked(async () => {
    const { signedOutNotices = {} } = await load('signedOutNotices');
    delete signedOutNotices[store];
    await save({ signedOutNotices });
  });
  if (change.previous === false) {
    const { run } = await load('run');
    if (!run?.active) {
      await chrome.alarms.create('resume', { delayInMinutes: 0.5 });
      await addLog('claiming resumes in 30 s');
    }
  }
  await refreshBadge();
}

async function onNeedsUser(message, sender, store) {
  const tabId = sender.tab.id;
  const reason = String(message.reason ?? '');
  const current = await locked(async () => {
    const { run } = await load('run');
    const cur = run?.active ? run.current : null;
    if (!cur || cur.tabId !== tabId || cur.store !== store) return null;
    // A check that reloads itself asks again on every load: told once.
    if (cur.needsUser?.reason === reason) return 'told';
    cur.needsUser = { reason, at: nowIso() };
    await save({ run });
    return cur;
  });
  if (current === 'told') return { ok: true };
  if (!current) return { ok: false };
  const name = storeName(store);
  await focusTab(tabId, sender.tab.windowId, false);
  const detail = message.detail ? ` ("${clip(message.detail, 60)}")` : '';
  const texts = {
    captcha: `${name} wants a captcha solved to claim ${current.title}. Its tab is open; the claim finishes after you solve it.`,
    gate: `${name} is asking something only you can answer to show ${current.title}${detail}. Its tab is open.`,
    securityCheck: `${name}'s security check is waiting for you in the ${current.title} tab.`,
    ageCheck: `Steam wants your date of birth before it shows ${current.title}. Answer it in its tab (Steam remembers it) and the claim carries on.`,
  };
  await notify(`needsUser:${tabId}`, `${name} needs you`, texts[reason] ?? `${current.title} needs you in its tab.`, true);
  await addLog(`${current.title}: waiting for you (${reason})`);
  await refreshBadge();
  return { ok: true };
}

async function onCheckoutStarted(message, sender, store) {
  const current = await locked(async () => {
    const { run } = await load('run');
    const cur = run?.active ? run.current : null;
    if (!cur || cur.tabId !== sender.tab.id || cur.store !== store) return null;
    cur.checkoutStarted = true;
    await save({ run });
    return cur;
  });
  if (current && message.loginKnown === false) {
    await addLog(`${current.title}: the page didn't say who's signed in (the header changed?); went on anyway`);
  }
  return { ok: true };
}

// One claim tab's outcome: recorded, the tab closed (or left open for you),
// and the next claim scheduled.
async function applyOutcome(tabId, outcomeRaw, { detail = '', why = null, keepTab: keepOverride = null, store = null } = {}) {
  const outcome = OUTCOMES.has(outcomeRaw) ? outcomeRaw : 'failed';
  const settings = await getSettings();
  const result = await locked(async () => {
    const st = await load(['run', 'records', 'leftOpen', 'newClaims', 'catalog', 'history']);
    const run = st.run;
    const current = run?.active ? run.current : null;
    if (!current || current.tabId !== tabId) return null;
    if (store && current.store !== store) return null;
    const records = st.records ?? {};
    const leftOpen = st.leftOpen ?? {};
    const record = { ...(records[current.key] ?? {}), store: current.store, title: current.title, kind: current.kind, detail: clip(detail) };
    const at = nowIso();
    const keepTab = keepOverride ?? (outcome === 'stalled' || outcome === 'userTimeout');
    let newClaims = st.newClaims ?? 0;
    let history = st.history ?? [];
    if (outcome === 'signedOut') {
      // Not an attempt: it's tried again as soon as you're signed in. The
      // rest of that store's queue waits too.
      delete record.lastTry;
      record.tries = Math.max(0, (record.tries ?? 1) - 1);
      if (!record.result) record.result = 'signedOut';
      run.queue = run.queue.filter((q) => q.store !== current.store);
    } else {
      record.result = outcome;
      record.at = at;
      record.why = why ?? null;
    }
    if (outcome === 'claimed') {
      newClaims += 1;
      run.claimed = [...(run.claimed ?? []), current.key];
      history = [...history, { key: current.key, store: current.store, title: current.title, kind: current.kind, at }].slice(-HISTORY_MAX);
      if (current.kind !== 'dlc') {
        // The same store's DLC that needed its base game gets another try.
        const have = new Set(run.queue.map((q) => q.key));
        for (const item of st.catalog?.items ?? []) {
          if (storeOf(item) === current.store && item.kind === 'dlc' && records[item.key]?.result === 'needsBaseGame' && !have.has(item.key)) {
            run.queue.push(slimItem(item));
          }
        }
      }
    }
    records[current.key] = record;
    if (keepTab) leftOpen[tabId] = current.key;
    run.current = null;
    await save({ run, records, leftOpen, newClaims, history });
    return { current, keepTab, record, checkoutStarted: Boolean(current.checkoutStarted) };
  });
  if (!result) return { ok: false };

  const { current, record } = result;
  const name = storeName(current.store);
  await chrome.notifications.clear(`needsUser:${tabId}`);
  await chrome.notifications.clear(`leftStore:${tabId}`);
  if (!result.keepTab) await closeTab(tabId);
  await addLog(`${current.title} (${name}): ${describeOutcome(outcome, record)}`);
  const isGame = current.kind === 'game' || current.kind === 'bundle';
  switch (outcome) {
    case 'claimed':
      if (settings.notifyClaimed) {
        await notify(`claimed:${current.key}`, `Claimed on ${name}`, `${current.title} is now in your ${name} library.${current.store === 'gog'
          ? " (GOG's giveaways usually sign you up for its newsletter; you can unsubscribe in your GOG account's settings.)" : ''}`);
      }
      if (isGame && current.store === 'epic') await findAddons(current);
      break;
    case 'owned':
      if (isGame && current.store === 'epic') await findAddons(current);
      break;
    case 'signedOut':
      await recordLogin(current.store, false);
      await maybeNotifySignedOut(current.store);
      break;
    case 'notFreeHere': {
      const { catalog } = await load('catalog');
      if (catalog) await notifyElsewhere(catalog, settings);
      break;
    }
    case 'stalled':
    case 'userTimeout':
      await notify(`stalled:${tabId}`, `Finish claiming ${current.title}`, outcome === 'userTimeout'
        ? `${name} is still waiting for you (a captcha or a check). The tab is open: finish it there.`
        : `The claim didn't finish by itself. The tab is open: finish it there.${record.detail ? ` (${clip(record.detail, 90)})` : ''}`, true);
      break;
    case 'failed':
      await maybeNotifyFailed(current, record);
      break;
    default:
  }
  await refreshBadge();
  let pause = 0;
  if (current.store === 'epic' && result.checkoutStarted) pause = randomPauseMs(Math.random, 'epic');
  else if (current.store !== 'epic' && outcome === 'claimed') pause = randomPauseMs(Math.random, current.store);
  await scheduleNext(pause);
  return { ok: true };
}

function describeOutcome(outcome, record) {
  switch (outcome) {
    case 'claimed': return `claimed ✓${record.detail ? ` (${record.detail})` : ''}`;
    case 'owned': return 'already in your library';
    case 'signedOut': return 'not claimed: signed out';
    case 'notFreeHere': return record.why === 'price'
      ? `not free for your account (the page shows "${record.detail}")`
      : 'not available in your region';
    case 'needsBaseGame': return 'needs the base game';
    case 'userTimeout': return 'waited for you; tab left open';
    case 'stalled': return `the claim didn't finish; tab left open (${record.detail})`;
    default: return `failed: ${record.detail}`;
  }
}

async function onTabRemoved(tabId) {
  const fetchTab = fetchTabs.get(tabId);
  if (fetchTab) fetchTabs.delete(tabId);
  const current = await locked(async () => {
    const { run, records = {}, leftOpen = {} } = await load(['run', 'records', 'leftOpen']);
    const updates = {};
    if (leftOpen[tabId]) {
      delete leftOpen[tabId];
      updates.leftOpen = leftOpen;
    }
    let cur = null;
    if (run?.active && run.current?.tabId === tabId) {
      cur = run.current;
      records[cur.key] = {
        ...(records[cur.key] ?? {}), store: cur.store, title: cur.title, kind: cur.kind,
        result: 'failed', detail: 'the claim tab was closed before it finished', at: nowIso(),
      };
      run.current = null;
      Object.assign(updates, { run, records });
    }
    if (Object.keys(updates).length) await save(updates);
    return cur;
  });
  await chrome.notifications.clear(`needsUser:${tabId}`);
  if (!current) return;
  await addLog(`${current.title}: the claim tab was closed before it finished`);
  await refreshBadge();
  await scheduleNext(0);
}

// ---------- Epic DLC: a claimed game's own free add-ons ----------

async function findAddons(current) {
  const settings = await getSettings();
  if (!settings.claimDlc) return;
  const { addonsFound = {} } = await load('addonsFound');
  if (addonsFound[current.key]) return;
  const slug = current.key.split('/')[1];
  let found;
  try {
    found = await fetchFreeAddons({ slug, title: current.title, namespace: current.namespace }, settings.country || BASE_COUNTRY);
  } catch (error) {
    await addLog(`${current.title}: free add-on lookup failed (${clip(error?.message ?? error, 100)})`);
    return;
  }
  const items = found.items.map((item) => ({ ...item, parent: current.key }));
  const queued = await locked(async () => {
    const st = await load(['addonsFound', 'run', 'records', 'catalog']);
    const map = st.addonsFound ?? {};
    map[current.key] = { at: nowIso(), namespace: found.namespace, items };
    const records = st.records ?? {};
    let count = 0;
    const run = st.run;
    if (run?.active) {
      const have = new Set([run.current?.key, ...run.queue.map((q) => q.key)]);
      for (const item of items) {
        if (!have.has(item.key) && !DONE.has(records[item.key]?.result)) {
          run.queue.push(slimItem(item));
          count += 1;
        }
      }
    }
    const catalog = st.catalog;
    if (catalog) {
      const known = new Set(catalog.items.map((i) => i.key));
      for (const item of items) {
        if (!known.has(item.key)) catalog.items.push({ ...item, status: 'current', sources: ['addon'], freeHere: true, freeElsewhere: false });
      }
    }
    await save({ addonsFound: map, run, catalog });
    return count;
  });
  if (!found.namespace) {
    await addLog(`${current.title}: not found in Epic's store search, so its free add-ons weren't looked up`);
  } else {
    await addLog(`${current.title}: ${items.length ? `free add-ons: ${items.map((i) => i.title).join(', ')}` : 'no free add-ons'}${queued ? ` (${queued} queued)` : ''}`);
  }
}

// ---------- notifications ----------

async function notify(id, title, message, sticky = false) {
  try {
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/128.png'),
      title,
      message,
      priority: sticky ? 2 : 0,
      requireInteraction: sticky,
    });
  } catch (error) {
    console.warn('[free-game-grabber] notification failed', error);
  }
}

async function maybeNotifySignedOut(store) {
  const { catalog, records = {}, signedOutNotices = {} } = await load(['catalog', 'records', 'signedOutNotices']);
  const waiting = waitingItems(catalog?.items ?? [], records, store);
  const decision = signedOutNotice({ waiting, prev: signedOutNotices[store] ?? null, now: new Date() });
  if (!decision) return;
  await locked(async () => {
    const { signedOutNotices: latest = {} } = await load('signedOutNotices');
    latest[store] = decision.next;
    await save({ signedOutNotices: latest });
  });
  if (!decision.notify) return;
  const name = storeName(store);
  const ends = waiting.map((i) => Date.parse(i.end)).filter(Number.isFinite);
  const until = ends.length ? ` (free until ${formatWhen(new Date(Math.min(...ends)).toISOString())})` : '';
  await notify(`signedOut:${store}`, decision.lastChance ? `Last chance: log in to ${name}` : `Log in to ${name} to claim free games`,
    `${listNames(waiting)} can't be claimed while you're signed out${until}. Click to log in; claiming resumes by itself.`, true);
  await addLog(`told you to log in to ${name}`);
}

async function maybeNotifyFailed(current, record) {
  const last = record.failNotifiedAt ? Date.parse(record.failNotifiedAt) : 0;
  if (Date.now() - last < FAIL_RENOTIFY_MS) return;
  await locked(async () => {
    const { records = {} } = await load('records');
    if (records[current.key]) {
      records[current.key].failNotifiedAt = nowIso();
      await save({ records });
    }
  });
  await notify(`failed:${current.key}`, `Couldn't claim ${current.title}`,
    `${record.detail || "The page didn't look as expected."} It's tried again in a few hours; Retry in the popup tries now.`);
}

async function notifyElsewhere(catalog, settings) {
  const { records = {}, notifiedElsewhere = {} } = await load(['records', 'notifiedElsewhere']);
  const fresh = elsewhereToNotify(catalog.items, records, notifiedElsewhere);
  if (!fresh.length) return;
  const at = nowIso();
  const cutoff = Date.now() - 60 * 24 * 60 * 60_000;
  const kept = Object.fromEntries(Object.entries(notifiedElsewhere).filter(([, when]) => Date.parse(when) > cutoff));
  for (const item of fresh) kept[item.key] = at;
  await save({ notifiedElsewhere: kept });
  const country = countryName(catalog.country);
  const names = fresh.map((i) => i.title).join(', ');
  await addLog(`free on Epic elsewhere, not in ${country}: ${names}`);
  if (!settings.notifyElsewhere) return;
  await notify('elsewhere', `Free elsewhere, not in ${country}`,
    `${names} ${fresh.length === 1 ? 'is' : 'are'} free on Epic in other countries but not for ${country}. Checked daily; claimed if that changes.`);
}

// Humble and Xbox: told once per item; the notification opens its page.
async function notifyManual(catalog, settings) {
  const { records = {}, notifiedManual = {} } = await load(['records', 'notifiedManual']);
  const fresh = manualToNotify(catalog.items, records, notifiedManual, settings.stores);
  if (!fresh.length) return;
  const at = nowIso();
  const cutoff = Date.now() - 60 * 24 * 60 * 60_000;
  const kept = Object.fromEntries(Object.entries(notifiedManual).filter(([, when]) => Date.parse(when) > cutoff));
  for (const item of fresh) kept[item.key] = at;
  await save({ notifiedManual: kept });
  for (const item of fresh) {
    const name = storeName(storeOf(item));
    await addLog(`free on ${name}: ${item.title}${item.end ? ` (until ${formatWhen(item.end)})` : ''}; ${name} claims are yours to click`);
    if (!settings.notifyManual) continue;
    await notify(`manual:${item.key}`, `Free on ${name}: ${item.title}`,
      `A ${kindWord(item.kind)} free to keep${item.end ? ` until ${formatWhen(item.end)}` : ''}. Click to open it and claim it (the extension doesn't click ${name}'s checkout).`, true);
  }
}

async function onNotificationClicked(id) {
  await chrome.notifications.clear(id);
  const signedOut = id.match(/^signedOut:([a-z]+)$/);
  if (signedOut && STORES[signedOut[1]]) {
    await openLoginTab(signedOut[1]);
    return;
  }
  const tabMatch = id.match(/^(?:needsUser|stalled|leftStore):(\d+)$/);
  if (tabMatch) {
    const tabId = Number(tabMatch[1]);
    try {
      const tab = await chrome.tabs.get(tabId);
      await focusTab(tabId, tab.windowId, true);
    } catch {
      // the tab is gone
    }
    return;
  }
  const keyed = id.match(/^(?:failed|manual|claimed):(.+)$/);
  if (keyed && isClaimableKey(keyed[1])) {
    const { catalog } = await load('catalog');
    const item = (catalog?.items ?? []).find((i) => i.key === keyed[1]);
    const url = item?.url;
    if (url && storeOfUrl(url)) await chrome.tabs.create({ url, active: true });
  }
}

async function scheduleDropAlarms(catalog) {
  const now = new Date();
  const at = nextDropAt(catalog.items, now);
  if (at) {
    await chrome.alarms.create('drop', { when: at.getTime() });
    const { dropAt } = await load('dropAt');
    if (dropAt !== at.toISOString()) {
      await save({ dropAt: at.toISOString() });
      await addLog(`next Epic drop check: ${formatWhen(at.toISOString())}`);
    }
  }
  if (needsDropRecheck(catalog.items, now)) {
    await chrome.alarms.create('dropRecheck', { delayInMinutes: 15 });
    await addLog('a new Epic game has no store page yet; checking again in 15 min');
  }
}

// ---------- badge, popup, small helpers ----------

async function refreshBadge() {
  const { run, login, catalog, records = {}, newClaims = 0, settings } = await load(['run', 'login', 'catalog', 'records', 'newClaims', 'settings']);
  const items = catalog?.items ?? [];
  const stores = sanitizeSettings(settings).stores;
  const signedOut = signedOutStores(items, records, loginStates(login), stores);
  const problems = problemItems(items, records).length;
  const badge = badgeFor({ runActive: Boolean(run?.active), signedOutWaiting: signedOut.length, problems, newClaims });
  await chrome.action.setBadgeText({ text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ color: badge.color });
  let title = 'Free Game Grabber';
  if (run?.active) title += ': checking…';
  else if (signedOut.length) title += `: log in to ${signedOut.map(storeName).join(', ')} to claim`;
  else if (problems) title += ': a claim needs you';
  await chrome.action.setTitle({ title });
}

async function popupState() {
  const settings = await getSettings();
  const state = await load(['catalog', 'records', 'login', 'run', 'lastRun', 'log', 'newClaims', 'history', 'dropAt']);
  return {
    ...state,
    settings,
    log: (state.log ?? []).slice(-80),
    countryName: countryName(settings.country || BASE_COUNTRY),
  };
}

// "Claim the game in this tab": an Epic product page, a Steam app page or an
// IndieGala freebie page you have open.
async function claimActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const url = tab?.url ?? '';
  const store = storeOfUrl(url);
  const key = store && store !== 'gog' ? pageKeyFor(store, url, null) : null;
  if (!key) return { ok: false, error: 'Open a game or DLC page on Epic, Steam or IndieGala first.' };
  const title = clip(String(tab.title ?? '').split(/ \| | on Steam$| - galaFreebies/)[0], 80) || key;
  const item = { key, store, title, kind: store === 'epic' ? 'manual' : 'game', namespace: null };
  if (store === 'steam') item.appId = Number(key.split('/')[1]);
  if (store === 'indiegala') item.url = `https://freebies.indiegala.com/${key.slice('indiegala:'.length)}`;
  startRun('thisTab', { manual: true, extraItems: [item] }).catch(logError('claim this tab'));
  return { ok: true, title };
}

// You claimed a Humble or Xbox game yourself: recorded, and no more reminders.
async function markDone(key) {
  if (!isClaimableKey(key)) return { ok: false, error: 'not an item key' };
  const done = await locked(async () => {
    const { records = {}, catalog, history = [] } = await load(['records', 'catalog', 'history']);
    const item = (catalog?.items ?? []).find((i) => i.key === key);
    if (!item) return null;
    const at = nowIso();
    records[key] = { ...(records[key] ?? {}), store: storeOf(item), title: item.title, kind: item.kind, result: 'claimed', at, detail: 'claimed by you' };
    const next = [...history, { key, store: storeOf(item), title: item.title, kind: item.kind, at, byYou: true }].slice(-HISTORY_MAX);
    await save({ records, history: next });
    return item;
  });
  if (!done) return { ok: false, error: 'not in the list' };
  await chrome.notifications.clear(`manual:${key}`);
  await addLog(`${done.title} (${storeName(storeOf(done))}): marked as claimed by you`);
  await refreshBadge();
  return { ok: true };
}

async function saveSettings(input) {
  const before = await getSettings();
  const next = sanitizeSettings({ ...before, ...(input ?? {}), stores: { ...before.stores, ...(input?.stores ?? {}) } });
  if (!next.country) next.country = before.country;
  await save({ settings: next });
  await ensurePeriodicAlarm(next);
  const turnedOn = STORE_ORDER.filter((id) => next.stores[id] && !before.stores[id]);
  const changedCountry = next.country !== before.country;
  if (changedCountry) await addLog(`country changed to ${countryName(next.country)} (${next.country})`);
  if (turnedOn.length) await addLog(`turned on: ${turnedOn.map(storeName).join(', ')}`);
  if (changedCountry || turnedOn.length) {
    const { run } = await load('run');
    if (!run?.active) {
      try {
        await refreshCatalog('settings changed');
      } catch (error) {
        await addLog(`couldn't refresh the list (${clip(error?.message ?? error)})`);
      }
    }
  }
  await refreshBadge();
  return { ok: true, settings: next };
}

async function openLoginTab(store) {
  await chrome.tabs.create({ url: STORES[store].login, active: true });
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // already closed
  }
}

// Selects the tab. `raise` also focuses its window; otherwise the window only
// flashes in the taskbar, so a game you're playing isn't interrupted.
async function focusTab(tabId, windowId, raise) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    if (windowId != null) await chrome.windows.update(windowId, raise ? { focused: true } : { drawAttention: true });
  } catch (error) {
    console.warn('[free-game-grabber] focus failed', error);
  }
}

