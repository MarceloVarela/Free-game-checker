// The popup: reads the background's state and renders it. Text from the
// stores (titles, labels) only ever goes in through textContent.

import { STORES, STORE_ORDER, storeOfUrl } from '../lib/stores.js';
import { pageKeyFor } from '../lib/pages.js';

const COUNTRIES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE '
  + 'GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP '
  + 'KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF '
  + 'NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN '
  + 'SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA '
  + 'ZM ZW').split(' ');

// Pictures only from the stores' own image hosts.
const IMAGE_HOSTS = /(^|\.)(epicgames\.com|unrealengine\.com|steamstatic\.com|gog-statics\.com|indiegalacdn\.com|humblebundle\.com|imgix\.net|s-microsoft\.com)$/;
const EPIC_IMAGES = /(^|\.)(epicgames\.com|unrealengine\.com)$/;
const $ = (id) => document.getElementById(id);
let state = null;

const storeOf = (item) => item?.store ?? 'epic';

function send(message) {
  return chrome.runtime.sendMessage(message);
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function when(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function ago(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const minutes = Math.round((Date.now() - t) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : when(iso);
}

function imageUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !IMAGE_HOSTS.test(parsed.hostname)) return '';
    if (EPIC_IMAGES.test(parsed.hostname) && !parsed.search) parsed.search = '?h=108&quality=medium&resize=1&w=192';
    return parsed.toString();
  } catch {
    return '';
  }
}

function tagFor(item) {
  if (item.kind === 'dlc') return el('span', { class: 'tag', text: 'DLC' });
  if (item.kind === 'bundle') return el('span', { class: 'tag', text: 'Bundle' });
  return null;
}

function metaFor(item) {
  if (item.status === 'upcoming') return item.start ? `Free from ${when(item.start)}` : 'Free soon';
  const parts = [];
  if (item.sources?.includes('sale')) parts.push('publisher sale, -100%');
  if (storeOf(item) === 'steam') parts.push('free to keep, -100%');
  if (storeOf(item) === 'gog') parts.push('giveaway');
  if (storeOf(item) === 'indiegala') parts.push('freebie, DRM-free');
  if (item.end) parts.push(`free until ${when(item.end)}`);
  else if (item.sources?.includes('addon')) parts.push('free add-on');
  if (item.note) parts.push(item.note);
  return parts.join(' · ') || 'free now';
}

const loginOf = (store) => state.login?.[store]?.state ?? null;

// [text, css class, offer a claim button?]
function statusOf(item) {
  const run = state.run;
  const record = state.records?.[item.key];
  const store = storeOf(item);
  const name = STORES[store]?.name ?? store;
  if (STORES[store]?.claim === 'manual') {
    if (record?.result === 'claimed') return [`Claimed by you ✓ ${ago(record.at)}`, 'ok'];
    return [`Free to keep: claim it on ${name} yourself`, 'warn'];
  }
  if (run?.active && run.current?.key === item.key) {
    if (run.current.needsUser?.reason === 'captcha') return ['Needs you: solve the captcha in its tab', 'warn'];
    if (run.current.needsUser?.reason === 'ageCheck') return ['Needs you: Steam asks your date of birth in its tab', 'warn'];
    if (run.current.needsUser) return [`Needs you: answer ${name} in its tab`, 'warn'];
    if (run.current.leftStore) return ['Needs you: sign in, in its tab', 'warn'];
    return ['Claiming now…', 'busy'];
  }
  switch (record?.result) {
    case 'claimed': return [`Claimed ✓ ${ago(record.at)}`, 'ok'];
    case 'owned': return ['In your library ✓', 'ok'];
    case 'needsBaseGame': return ['Needs the base game (checked daily)', 'warn', true];
    case 'userTimeout': return ["Needs you: a captcha or check wasn't finished", 'warn', true];
    case 'stalled': return ["The claim didn't finish; its tab was left open", 'warn', true];
    case 'failed': return [`Couldn't claim: ${record.detail || 'unknown reason'}`, 'err', true];
    default:
  }
  if (item.noPage) return ['No store page yet (checked again soon)', 'muted'];
  if (loginOf(store) === false) return [`Waiting for you to log in to ${name}`, 'warn'];
  if (run?.active && run.queue?.some((q) => q.key === item.key)) return ['In the queue', 'busy'];
  if (state.settings.stores?.[store] === false) return [`${name} is off in Settings`, 'muted', true];
  if (item.kind === 'dlc' && !state.settings.claimDlc) return ['DLC claiming is off', 'muted', true];
  return ['Waiting for the next check', 'muted', true];
}

function elsewhereStatus(item) {
  const record = state.records?.[item.key];
  const why = record?.result === 'notFreeHere'
    ? (record.why === 'price' ? `the store shows a price ("${record.detail}")` : 'not sold in your region')
    : `not in ${state.countryName}'s free list`;
  return [`${why}${record?.lastTry ? `; checked ${ago(record.lastTry)}` : ''}`, 'muted', true];
}

function card(item, [text, cls, offerClaim], buttonLabel) {
  const img = el('img', { alt: '' });
  const src = imageUrl(item.image);
  if (src) {
    img.src = src;
    img.addEventListener('error', () => {
      const plain = item.image;
      if (img.src !== plain && imageUrl(plain)) img.src = plain;
    }, { once: true });
  }
  const store = storeOf(item);
  const href = storeOfUrl(item.url) ? item.url : STORES[store]?.home;
  const link = el('a', { href, target: '_blank', rel: 'noreferrer', text: item.title });
  const status = el('div', { class: `status ${cls}`, text });
  if (STORES[store]?.claim === 'manual') {
    if (state.records?.[item.key]?.result !== 'claimed') {
      status.append(
        el('button', { class: 'small', type: 'button', text: `Open on ${STORES[store].short}`, onclick: () => { void chrome.tabs.create({ url: href }); } }),
        el('button', { class: 'small', type: 'button', text: 'I claimed it', onclick: () => markDone(item.key) }),
      );
    }
  } else if (offerClaim && !item.noPage && STORES[store]) {
    const record = state.records?.[item.key];
    const label = buttonLabel ?? (record?.result && record.result !== 'signedOut' ? 'Retry' : 'Claim now');
    status.append(el('button', { class: 'small', type: 'button', text: label, onclick: () => claimKey(item.key) }));
  }
  return el('div', { class: 'card' },
    img,
    el('div', { class: 'body' },
      el('div', { class: 'title' }, link, tagFor(item)),
      el('div', { class: 'meta', text: metaFor(item) }),
      status));
}

function renderList(container, cards, emptyText) {
  container.replaceChildren(...(cards.length ? cards : [el('div', { class: 'empty', text: emptyText })]));
}

// One heading per store, in the usual order.
function grouped(items, makeCard) {
  const nodes = [];
  for (const store of STORE_ORDER) {
    const mine = items.filter((i) => storeOf(i) === store);
    if (!mine.length) continue;
    nodes.push(el('h3', {}, document.createTextNode(`${STORES[store].name} `), el('span', { class: 'count', text: `(${mine.length})` })));
    nodes.push(...mine.map(makeCard));
  }
  return nodes;
}

function renderLogins() {
  const chips = [];
  for (const store of STORE_ORDER) {
    if (STORES[store].claim !== 'auto' || state.settings.stores?.[store] === false) continue;
    const login = state.login?.[store];
    const name = STORES[store].short;
    if (login?.state === true) {
      chips.push(el('span', { class: 'chip ok', text: `${name} ✓`, title: `Signed in (seen ${ago(login.at)})` }));
    } else if (login?.state === false) {
      chips.push(el('button', {
        class: 'chip err', type: 'button', text: `${name}: log in`, title: `Signed out (seen ${ago(login.at)}). Click to log in.`,
        onclick: () => { void send({ type: 'openLogin', store }); },
      }));
    } else {
      chips.push(el('span', { class: 'chip', text: `${name} ?`, title: `Sign-in unknown: no ${STORES[store].name} page seen yet` }));
    }
  }
  $('logins').replaceChildren(...chips);
}

function render() {
  const items = state.catalog?.items ?? [];
  const records = state.records ?? {};
  renderLogins();

  const current = items.filter((i) => i.status === 'current');
  const isElsewhere = (i) => i.freeHere === false || records[i.key]?.result === 'notFreeHere';
  const now = current.filter((i) => !isElsewhere(i));
  const elsewhere = current.filter(isElsewhere);
  const coming = items.filter((i) => i.status === 'upcoming');

  // Signed out of a store that has something waiting: one banner for all.
  const blocked = STORE_ORDER.filter((store) => loginOf(store) === false && STORES[store].claim === 'auto'
    && state.settings.stores?.[store] !== false
    && now.some((i) => storeOf(i) === store && !i.noPage && !['claimed', 'owned', 'needsBaseGame'].includes(records[i.key]?.result)));
  if (blocked.length) {
    const names = blocked.map((s) => STORES[s].name).join(', ');
    const waiting = now.filter((i) => blocked.includes(storeOf(i)) && !['claimed', 'owned'].includes(records[i.key]?.result));
    const ends = waiting.map((i) => Date.parse(i.end)).filter(Number.isFinite);
    const until = ends.length ? ` (the first ends ${when(new Date(Math.min(...ends)).toISOString())})` : '';
    $('banner-text').textContent = `Not signed in to ${names}: ${waiting.length} free ${waiting.length === 1 ? 'item waits' : 'items wait'}${until}. After you log in, claiming starts by itself.`;
    $('banner-buttons').replaceChildren(...blocked.map((store) => el('button', {
      type: 'button', text: `Log in to ${STORES[store].name}`, onclick: () => { void send({ type: 'openLogin', store }); },
    })));
    $('banner').hidden = false;
  } else {
    $('banner').hidden = true;
  }

  renderList($('now'), grouped(now, (i) => card(i, statusOf(i))), state.catalog ? 'Nothing free right now.' : 'Not checked yet. Press "Check & claim now".');
  $('elsewhere-section').hidden = elsewhere.length === 0;
  $('elsewhere-title').textContent = `Free elsewhere, not in ${state.countryName}`;
  renderList($('elsewhere'), elsewhere.map((i) => card(i, elsewhereStatus(i), 'Check now')), '');
  $('coming-section').hidden = coming.length === 0;
  renderList($('coming'), coming.map((i) => card(i, i.freeHere === false
    ? [`may not be free in ${state.countryName}`, 'muted']
    : [i.noPage ? 'revealed at the drop' : 'claimed when it starts', 'muted'])), '');

  const history = [...(state.history ?? [])].reverse();
  $('history-title').textContent = `Claimed so far (${history.length})`;
  $('history').replaceChildren(...history.map((h) => el('li', {
    text: `${h.title}${h.kind === 'dlc' ? ' (DLC)' : ''} · ${STORES[h.store ?? 'epic']?.short ?? ''}${h.byYou ? ' (by you)' : ''} · ${when(h.at)}`,
  })));

  const lines = [];
  if (state.run?.active) lines.push('Checking now…');
  else if (state.lastRun) lines.push(`Last check ${ago(state.lastRun.at)}: ${state.lastRun.claimed} claimed${state.lastRun.note ? ` (${state.lastRun.note})` : ''}`);
  if (state.dropAt && Date.parse(state.dropAt) > Date.now()) lines.push(`Next Epic drop check: ${when(state.dropAt)}`);
  if (state.catalog?.failures?.length) lines.push(`Last list: ${state.catalog.failures.join('; ')}`);
  $('last-run').replaceChildren(...lines.map((line) => el('div', { text: line })));
  $('log').textContent = (state.log ?? []).slice().reverse().map((entry) => {
    const space = entry.indexOf(' ');
    return `${new Date(entry.slice(0, space)).toLocaleString()}  ${entry.slice(space + 1)}`;
  }).join('\n');

  renderSettings();
}

function renderSettings() {
  const form = $('settings-form');
  if (form.contains(document.activeElement) && document.activeElement !== document.body) return;
  const s = state.settings;
  form.auto.checked = s.auto;
  form.intervalHours.value = String(s.intervalHours);
  form.claimDlc.checked = s.claimDlc;
  form.notifyClaimed.checked = s.notifyClaimed;
  form.notifyElsewhere.checked = s.notifyElsewhere;
  form.notifyManual.checked = s.notifyManual;
  for (const store of STORE_ORDER) form[`store-${store}`].checked = s.stores?.[store] !== false;
  if (!form.country.options.length) {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    const options = COUNTRIES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name));
    form.country.replaceChildren(...options.map((o) => el('option', { value: o.code, text: o.name })));
  }
  form.country.value = s.country;
}

async function saveSettings() {
  const form = $('settings-form');
  await send({
    type: 'saveSettings',
    settings: {
      auto: form.auto.checked,
      intervalHours: Number(form.intervalHours.value),
      country: form.country.value,
      claimDlc: form.claimDlc.checked,
      notifyClaimed: form.notifyClaimed.checked,
      notifyElsewhere: form.notifyElsewhere.checked,
      notifyManual: form.notifyManual.checked,
      stores: Object.fromEntries(STORE_ORDER.map((store) => [store, form[`store-${store}`].checked])),
    },
  });
  document.activeElement?.blur?.();
  await refresh();
}

function note(text) {
  $('action-note').textContent = text;
  $('action-note').hidden = !text;
}

async function claimKey(key) {
  await send({ type: 'claimKey', key });
  note('Claiming in a background tab; the Activity log below shows each step.');
}

async function markDone(key) {
  await send({ type: 'markDone', key });
  await refresh();
}

async function refresh() {
  state = await send({ type: 'getState' });
  render();
}

let pending = null;
chrome.storage.onChanged.addListener(() => {
  clearTimeout(pending);
  pending = setTimeout(() => { refresh().catch(console.error); }, 200);
});

$('check').addEventListener('click', async () => {
  await send({ type: 'checkNow' });
  note('Checking every store now; claims open in background tabs.');
});
$('claim-tab').addEventListener('click', async () => {
  const answer = await send({ type: 'claimActiveTab' });
  note(answer?.ok ? `Claiming "${answer.title}" in a background tab.` : (answer?.error ?? 'Could not start.'));
});
$('settings-form').addEventListener('change', () => { saveSettings().catch(console.error); });

(async () => {
  void send({ type: 'popupOpened' });
  await refresh();
  // "Claim the game in this tab" only on an Epic, Steam or IndieGala item page.
  // Its address is readable here only on the stores' sites (host access).
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url ?? '';
  const store = storeOfUrl(url);
  $('claim-tab').hidden = !(store && store !== 'gog' && STORES[store].claim === 'auto' && pageKeyFor(store, url));
})().catch((error) => {
  console.error(error);
  note(`Couldn't load: ${error?.message ?? error}`);
});
