// Epic Free Games Claimer: background service worker (ES module).
//
// Event-driven: every step of a check is an alarm or a message, and all state
// is in chrome.storage.local, so Chrome stopping this worker (it does after
// ~30 s idle) loses nothing. Claim tabs open one at a time, in the background.

import { claimUrl, fetchFeed, keyFromUrl, productUrl } from './lib/feed.js';
import { fetchFreeAddons, fetchFreeSales } from './lib/search.js';
import {
  DONE, badgeFor, countryName, elsewhereToNotify, guessCountry, mergeCatalog, needsDropRecheck,
  nextDropAt, pickToClaim, problemItems, randomPauseMs, signedOutNotice, slimItem, waitingItems,
} from './lib/policy.js';
import { addLog, getSettings, load, sanitizeSettings, save } from './lib/state.js';

const LOGIN_URL = 'https://www.epicgames.com/id/login?redirectUrl=https%3A%2F%2Fstore.epicgames.com%2Fen-US%2F';
const STORE_PREFIX = 'https://store.epicgames.com/';
const BASE_COUNTRY = 'US';
const TAB_MAX_MS = 15 * 60_000;
const TAB_MAX_WITH_USER_MS = 20 * 60_000;
const RUN_STALE_MS = 2 * 60 * 60_000;
const FAIL_RENOTIFY_MS = 24 * 60 * 60_000;
const HISTORY_MAX = 300;
const OUTCOMES = new Set(['claimed', 'owned', 'signedOut', 'notFreeHere', 'needsBaseGame', 'userTimeout', 'stalled', 'failed']);
const CONTENT_MESSAGES = new Set(['hello', 'needsUser', 'checkoutStarted', 'result']);
const REASONS = {
  periodic: 'scheduled check', kick: 'start-up check', drop: 'drop check', dropRecheck: 'drop re-check',
  retry: 'retry (Epic was unreachable)', resume: 'signed in again', rerun: 'follow-up check', manual: 'Check & claim now',
  retryKey: 'Retry', thisTab: 'Claim the game in this tab',
};
const SOURCE_NAMES = {
  hereFeed: 'feed (your country)', hereSales: 'store search (your country)',
  baseFeed: 'feed (US)', baseSales: 'store search (US)',
};

const nowIso = () => new Date().toISOString();
const clip = (text, max = 160) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const idleRun = () => ({ active: false, queue: [], current: null, claimed: [] });
const formatWhen = (iso) => new Date(iso).toLocaleString(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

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
    console.error(`[epic-claimer] ${where}:`, error);
    void addLog(`error (${where}): ${clip(error?.message ?? error)}`);
  };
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
    await addLog(`country set to ${countryName(settings.country)} (${settings.country}), guessed from your time zone; change it in Settings if your Epic account is elsewhere`);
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

// ---------- a check: list what's free, then claim one tab at a time ----------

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
    await addLog(`couldn't reach Epic (${clip(error?.message ?? error)}); trying again in 30 min`);
    await chrome.alarms.create('retry', { delayInMinutes: 30 });
    await finishRun('Epic unreachable');
    return 'unreachable';
  }
  const settings = await getSettings();
  const titles = await locked(async () => {
    const { run, records = {}, leftOpen = {} } = await load(['run', 'records', 'leftOpen']);
    if (!run?.active) return [];
    const claiming = settings.auto || manual;
    const picked = claiming
      ? pickToClaim({
        items: catalog.items, records, now: new Date(), manual, onlyKeys,
        claimDlc: settings.claimDlc, openKeys: new Set(Object.values(leftOpen)),
      })
      : [];
    const extra = extraItems.filter((item) => !picked.some((p) => p.key === item.key));
    run.queue = [...extra, ...picked].map(slimItem);
    await save({ run });
    if (!claiming) await addLog('auto-claim is off, so this check only listed the games');
    return run.queue.map((q) => q.title);
  });
  if (titles.length) await addLog(`to claim: ${titles.join(', ')}`);
  await notifyElsewhere(catalog, settings);
  await scheduleDropAlarms(catalog);
  await openNext();
  return 'started';
}

// Asks the feed and the store search, for your country and for the US, and
// stores the merged list. Throws only when no feed answered at all.
async function refreshCatalog(label = 'check') {
  const settings = await getSettings();
  const country = settings.country || BASE_COUNTRY;
  const now = new Date();
  const jobs = [['hereFeed', fetchFeed(country, { now })], ['hereSales', fetchFreeSales(country, { now })]];
  if (country !== BASE_COUNTRY) {
    jobs.push(['baseFeed', fetchFeed(BASE_COUNTRY, { now })], ['baseSales', fetchFreeSales(BASE_COUNTRY, { now })]);
  }
  const settled = await Promise.allSettled(jobs.map(([, promise]) => promise));
  const got = {};
  const failures = [];
  jobs.forEach(([name], index) => {
    const outcome = settled[index];
    if (outcome.status === 'fulfilled') {
      got[name] = outcome.value;
    } else {
      got[name] = null;
      failures.push(`${SOURCE_NAMES[name]}: ${clip(outcome.reason?.message ?? outcome.reason, 100)}`);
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
  const catalog = { fetchedAt: now.toISOString(), country, items, failures };
  await save({ catalog });

  const current = items.filter((i) => i.status === 'current');
  const forYou = current.filter((i) => i.freeHere !== false);
  const summary = [
    `${forYou.length} free for you (${forYou.filter((i) => i.kind === 'dlc').length} DLC)`,
    `${current.length - forYou.length} free elsewhere only`,
    `${items.filter((i) => i.status === 'upcoming').length} coming`,
  ].join(', ');
  const asked = country === BASE_COUNTRY ? country : `${country} and US`;
  await addLog(`${label}: ${summary}; ${failures.length ? `failed: ${failures.join('; ')}` : `feed and store search answered for ${asked}`}`);
  return catalog;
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
    tabId = await openBackgroundTab(claimUrl(job.key));
  } catch (error) {
    await addLog(`${job.title}: couldn't open a tab (${clip(error?.message ?? error)})`);
    await locked(async () => {
      const { run } = await load('run');
      if (run?.current?.key === job.key && run.current.tabId == null) {
        run.current = null;
        await save({ run });
      }
    });
    await scheduleNext(false);
    return;
  }
  const kept = await locked(async () => {
    const { run, records = {} } = await load(['run', 'records']);
    if (!run?.active || run.current?.key !== job.key) return false;
    run.current.tabId = tabId;
    const record = records[job.key] ?? {};
    records[job.key] = { ...record, title: job.title, kind: job.kind, lastTry: nowIso(), tries: (record.tries ?? 0) + 1 };
    await save({ run, records });
    return true;
  });
  if (!kept) {
    await closeTab(tabId);
    return;
  }
  await addLog(`${job.title}: claim tab opened`);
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

// After a checkout, a random 30-90 s pause (fewer captchas); otherwise 3 s.
async function scheduleNext(afterCheckout) {
  const { run } = await load('run');
  if (!run?.active || run.current) return;
  if (!run.queue.length) {
    await finishRun();
    return;
  }
  if (afterCheckout) {
    const ms = randomPauseMs();
    await chrome.alarms.create('next', { when: Date.now() + ms });
    await addLog(`next claim in ${Math.round(ms / 1000)} s`);
  } else {
    // The watchdog picks the queue up if the worker stops before this fires.
    setTimeout(() => { openNext().catch(logError('next claim')); }, 3000);
  }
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

// Every minute while a check runs: a claim tab that left the store, went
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
      await scheduleNext(false);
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
  // store, so an unreadable one has left it: in practice, Epic's sign-in page.
  const url = tab.url || tab.pendingUrl || '';
  let leftStore = current.leftStore;
  if (!url.startsWith(STORE_PREFIX) && !current.leftStore) {
    leftStore = true;
    await locked(async () => {
      const st = await load('run');
      if (st.run?.current?.tabId === current.tabId) {
        st.run.current.leftStore = true;
        await save({ run: st.run });
      }
    });
    await focusTab(current.tabId, tab.windowId, false);
    await notify(`leftStore:${current.tabId}`, 'Epic wants you to sign in',
      `The claim tab for ${current.title} left the store (usually for Epic's sign-in page). Sign in there and the claim carries on.`, true);
    await addLog(`${current.title}: the claim tab left the store (sign-in page?)`);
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
    if (!sender.tab || !String(sender.url ?? '').startsWith(STORE_PREFIX)) return { ok: false };
    if (type === 'hello') return onHello(message, sender);
    if (type === 'needsUser') return onNeedsUser(message, sender);
    if (type === 'checkoutStarted') return onCheckoutStarted(message, sender);
    return applyOutcome(sender.tab.id, message.outcome, { detail: message.detail, why: message.why });
  }
  // Everything else comes from the popup only.
  if (sender.tab || sender.id !== chrome.runtime.id) return { ok: false };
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
      if (!/^(?:p|bundle)\/[A-Za-z0-9._-]+$/.test(key)) return { ok: false, error: 'not a product key' };
      startRun('retryKey', { manual: true, onlyKeys: [key] }).catch(logError('retry'));
      return { ok: true };
    }
    case 'claimActiveTab':
      return claimActiveTab();
    case 'openLogin':
      await openLoginTab();
      return { ok: true };
    case 'saveSettings':
      return saveSettings(message.settings);
    default:
      return { ok: false, error: `unknown message ${type}` };
  }
}

// Every store page says whether you're signed in; a claim tab also learns
// it's one (by tab id), so a page that reloads carries on with the claim.
async function onHello(message, sender) {
  const tabId = sender.tab.id;
  const pageKey = keyFromUrl(sender.url);
  await recordLogin(message.login);
  const reply = await locked(async () => {
    const { run } = await load('run');
    const current = run?.active ? run.current : null;
    if (!current) return { claim: false };
    const isClaimTab = current.tabId === tabId || (current.tabId == null && pageKey === current.key);
    if (!isClaimTab) return { claim: false };
    current.tabId = tabId;
    current.hellos = (current.hellos ?? 0) + 1;
    let answer;
    if (!pageKey && (current.hellos > 1 || current.leftStore)) {
      // Back on the store after a sign-in, but not on the game's page.
      answer = { claim: false, goto: claimUrl(current.key) };
    } else if (pageKey && current.landedKey && pageKey !== current.landedKey && pageKey !== current.key) {
      answer = { claim: false }; // you took the tab to another page
    } else {
      current.landedKey = current.landedKey ?? pageKey;
      answer = { claim: true, job: { key: current.key, title: current.title, kind: current.kind } };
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

async function recordLogin(value) {
  if (value !== true && value !== false) return;
  const change = await locked(async () => {
    const { login } = await load('login');
    const previous = login?.state ?? null;
    const stale = !login?.at || Date.now() - Date.parse(login.at) > 60 * 60_000;
    if (previous === value && !stale) return null;
    await save({ login: { state: value, at: nowIso() } });
    return previous === value ? null : { previous, value };
  });
  if (!change) return;
  if (change.value === false) {
    await addLog('Epic: signed out');
    await refreshBadge();
    return;
  }
  await addLog('Epic: signed in');
  await chrome.notifications.clear('signedOut');
  await save({ signedOutNotice: null });
  if (change.previous === false) {
    const { run } = await load('run');
    if (!run?.active) {
      await chrome.alarms.create('resume', { delayInMinutes: 0.5 });
      await addLog('claiming resumes in 30 s');
    }
  }
  await refreshBadge();
}

async function onNeedsUser(message, sender) {
  const tabId = sender.tab.id;
  const reason = String(message.reason ?? '');
  const current = await locked(async () => {
    const { run } = await load('run');
    const cur = run?.active ? run.current : null;
    if (!cur || cur.tabId !== tabId) return null;
    // A check that reloads itself asks again on every load: told once.
    if (cur.needsUser?.reason === reason) return 'told';
    cur.needsUser = { reason, at: nowIso() };
    await save({ run });
    return cur;
  });
  if (current === 'told') return { ok: true };
  if (!current) return { ok: false };
  await focusTab(tabId, sender.tab.windowId, false);
  const texts = {
    captcha: `Epic wants a captcha solved to claim ${current.title}. Its tab is open; the claim finishes after you solve it.`,
    gate: `Epic is asking something only you can answer to show ${current.title}${message.detail ? ` ("${clip(message.detail, 60)}")` : ''}. Its tab is open.`,
    securityCheck: `Epic's security check is waiting for you in the ${current.title} tab.`,
  };
  await notify(`needsUser:${tabId}`, 'Epic needs you', texts[message.reason] ?? `${current.title} needs you in its tab.`, true);
  await addLog(`${current.title}: waiting for you (${message.reason})`);
  await refreshBadge();
  return { ok: true };
}

async function onCheckoutStarted(message, sender) {
  const current = await locked(async () => {
    const { run } = await load('run');
    const cur = run?.active ? run.current : null;
    if (!cur || cur.tabId !== sender.tab.id) return null;
    cur.checkoutStarted = true;
    await save({ run });
    return cur;
  });
  if (current && message.loginKnown === false) {
    await addLog(`${current.title}: the page didn't say who's signed in (Epic's header changed?); clicked "Get" anyway`);
  }
  return { ok: true };
}

// One claim tab's outcome: recorded, the tab closed (or left open for you),
// and the next claim scheduled.
async function applyOutcome(tabId, outcomeRaw, { detail = '', why = null, keepTab: keepOverride = null } = {}) {
  const outcome = OUTCOMES.has(outcomeRaw) ? outcomeRaw : 'failed';
  const settings = await getSettings();
  const result = await locked(async () => {
    const st = await load(['run', 'records', 'leftOpen', 'newClaims', 'catalog', 'history']);
    const run = st.run;
    const current = run?.active ? run.current : null;
    if (!current || current.tabId !== tabId) return null;
    const records = st.records ?? {};
    const leftOpen = st.leftOpen ?? {};
    const record = { ...(records[current.key] ?? {}), title: current.title, kind: current.kind, detail: clip(detail) };
    const at = nowIso();
    const keepTab = keepOverride ?? (outcome === 'stalled' || outcome === 'userTimeout');
    let newClaims = st.newClaims ?? 0;
    let history = st.history ?? [];
    if (outcome === 'signedOut') {
      // Not an attempt: it's tried again as soon as you're signed in.
      delete record.lastTry;
      record.tries = Math.max(0, (record.tries ?? 1) - 1);
      if (!record.result) record.result = 'signedOut';
      run.queue = [];
    } else {
      record.result = outcome;
      record.at = at;
      record.why = why ?? null;
    }
    if (outcome === 'claimed') {
      newClaims += 1;
      run.claimed = [...(run.claimed ?? []), current.key];
      history = [...history, { key: current.key, title: current.title, kind: current.kind, at }].slice(-HISTORY_MAX);
      if (current.kind !== 'dlc') {
        // DLC that needed its base game gets another try.
        const have = new Set(run.queue.map((q) => q.key));
        for (const item of st.catalog?.items ?? []) {
          if (item.kind === 'dlc' && records[item.key]?.result === 'needsBaseGame' && !have.has(item.key)) run.queue.push(slimItem(item));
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
  await chrome.notifications.clear(`needsUser:${tabId}`);
  await chrome.notifications.clear(`leftStore:${tabId}`);
  if (!result.keepTab) await closeTab(tabId);
  await addLog(`${current.title}: ${describeOutcome(outcome, record)}`);
  const isGame = current.kind === 'game' || current.kind === 'bundle';
  switch (outcome) {
    case 'claimed':
      if (settings.notifyClaimed) await notify(`claimed:${current.key}`, 'Claimed on Epic', `${current.title} is now in your Epic library.`);
      if (isGame) await findAddons(current);
      break;
    case 'owned':
      if (isGame) await findAddons(current);
      break;
    case 'signedOut':
      await recordLogin(false);
      await maybeNotifySignedOut();
      break;
    case 'notFreeHere': {
      const { catalog } = await load('catalog');
      if (catalog) await notifyElsewhere(catalog, settings);
      break;
    }
    case 'stalled':
    case 'userTimeout':
      await notify(`stalled:${tabId}`, `Finish claiming ${current.title}`, outcome === 'userTimeout'
        ? 'Epic is still waiting for you (a captcha or a check). The tab is open: finish it there.'
        : `The checkout didn't finish by itself. The tab is open: finish it there.${record.detail ? ` (${clip(record.detail, 90)})` : ''}`, true);
      break;
    case 'failed':
      await maybeNotifyFailed(current, record);
      break;
    default:
  }
  await refreshBadge();
  await scheduleNext(result.checkoutStarted);
  return { ok: true };
}

function describeOutcome(outcome, record) {
  switch (outcome) {
    case 'claimed': return `claimed ✓ (${record.detail})`;
    case 'owned': return 'already in your library';
    case 'signedOut': return 'not claimed: signed out of Epic';
    case 'notFreeHere': return record.why === 'price'
      ? `not free for your account (the page shows "${record.detail}")`
      : 'not available in your region';
    case 'needsBaseGame': return 'needs the base game';
    case 'userTimeout': return 'waited for you; tab left open';
    case 'stalled': return `checkout didn't finish; tab left open (${record.detail})`;
    default: return `failed: ${record.detail}`;
  }
}

async function onTabRemoved(tabId) {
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
        ...(records[cur.key] ?? {}), title: cur.title, kind: cur.kind,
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
  await scheduleNext(false);
}

// ---------- DLC: a claimed game's own free add-ons ----------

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
    await addLog(`${current.title}: not found in the store search, so its free add-ons weren't looked up`);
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
    console.warn('[epic-claimer] notification failed', error);
  }
}

async function maybeNotifySignedOut() {
  const { catalog, records = {}, signedOutNotice: previous } = await load(['catalog', 'records', 'signedOutNotice']);
  const waiting = waitingItems(catalog?.items ?? [], records);
  const decision = signedOutNotice({ waiting, prev: previous ?? null, now: new Date() });
  if (!decision) return;
  await save({ signedOutNotice: decision.next });
  if (!decision.notify) return;
  const names = waiting.slice(0, 3).map((i) => i.title).join(', ') + (waiting.length > 3 ? ` and ${waiting.length - 3} more` : '');
  const ends = waiting.map((i) => Date.parse(i.end)).filter(Number.isFinite);
  const until = ends.length ? ` (free until ${formatWhen(new Date(Math.min(...ends)).toISOString())})` : '';
  await notify('signedOut', decision.lastChance ? 'Last chance: log in to Epic' : 'Log in to Epic to claim free games',
    `${names} can't be claimed while you're signed out${until}. Click to log in; claiming resumes by itself.`, true);
  await addLog('told you to log in to Epic');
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
  await addLog(`free elsewhere, not in ${country}: ${names}`);
  if (!settings.notifyElsewhere) return;
  await notify('elsewhere', `Free elsewhere, not in ${country}`,
    `${names} ${fresh.length === 1 ? 'is' : 'are'} free in other countries but not for ${country}. Checked daily; claimed if that changes.`);
}

async function onNotificationClicked(id) {
  await chrome.notifications.clear(id);
  if (id === 'signedOut') {
    await openLoginTab();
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
  const failed = id.match(/^failed:((?:p|bundle)\/[A-Za-z0-9._-]+)$/);
  if (failed) await chrome.tabs.create({ url: productUrl(failed[1]), active: true });
}

async function scheduleDropAlarms(catalog) {
  const now = new Date();
  const at = nextDropAt(catalog.items, now);
  if (at) {
    await chrome.alarms.create('drop', { when: at.getTime() });
    const { dropAt } = await load('dropAt');
    if (dropAt !== at.toISOString()) {
      await save({ dropAt: at.toISOString() });
      await addLog(`next drop check: ${formatWhen(at.toISOString())}`);
    }
  }
  if (needsDropRecheck(catalog.items, now)) {
    await chrome.alarms.create('dropRecheck', { delayInMinutes: 15 });
    await addLog('a new free game has no store page yet; checking again in 15 min');
  }
}

// ---------- badge, popup, small helpers ----------

async function refreshBadge() {
  const { run, login, catalog, records = {}, newClaims = 0 } = await load(['run', 'login', 'catalog', 'records', 'newClaims']);
  const items = catalog?.items ?? [];
  const waiting = waitingItems(items, records).length;
  const problems = problemItems(items, records).length;
  const loginState = login?.state ?? null;
  const badge = badgeFor({ runActive: Boolean(run?.active), login: loginState, waitingCount: waiting, problems, newClaims });
  await chrome.action.setBadgeText({ text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ color: badge.color });
  let title = 'Epic Free Games Claimer';
  if (run?.active) title += ': checking…';
  else if (loginState === false && waiting) title += ': log in to Epic to claim';
  else if (problems) title += ': a claim needs you';
  await chrome.action.setTitle({ title });
}

async function popupState() {
  const settings = await getSettings();
  const state = await load(['catalog', 'records', 'login', 'run', 'lastRun', 'log', 'newClaims', 'history', 'dropAt']);
  return {
    ...state,
    settings,
    log: (state.log ?? []).slice(-50),
    countryName: countryName(settings.country || BASE_COUNTRY),
  };
}

async function claimActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const key = keyFromUrl(tab?.url ?? '');
  if (!key) return { ok: false, error: 'Open a game or DLC page on store.epicgames.com first.' };
  const title = clip(String(tab.title ?? '').split(' | ')[0], 80) || key;
  startRun('thisTab', { manual: true, extraItems: [{ key, title, kind: 'manual', namespace: null }] }).catch(logError('claim this tab'));
  return { ok: true, title };
}

async function saveSettings(input) {
  const before = await getSettings();
  const next = sanitizeSettings({ ...before, ...(input ?? {}) });
  if (!next.country) next.country = before.country;
  await save({ settings: next });
  await ensurePeriodicAlarm(next);
  if (next.country !== before.country) {
    await addLog(`country changed to ${countryName(next.country)} (${next.country})`);
    try {
      await refreshCatalog('country change');
    } catch (error) {
      await addLog(`couldn't refresh the list (${clip(error?.message ?? error)})`);
    }
  }
  await refreshBadge();
  return { ok: true, settings: next };
}

async function openLoginTab() {
  await chrome.tabs.create({ url: LOGIN_URL, active: true });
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
    console.warn('[epic-claimer] focus failed', error);
  }
}
