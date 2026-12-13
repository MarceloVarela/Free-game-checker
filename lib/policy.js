// Decisions, kept free of chrome.* so node --test can check them.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const RETRY_AFTER_MS = 5 * HOUR;          // a failed game waits this long (manual runs don't)
export const PROBE_EVERY_MS = 24 * HOUR;         // "not free for you" / "needs base game": re-checked daily
export const DROP_DELAY_MS = 3 * MINUTE;         // check this long after a drop time
export const DROP_RECHECK_WINDOW_MS = 2 * HOUR;  // keep re-checking a drop with no store page this long
export const SIGNED_OUT_RENOTIFY_MS = 12 * HOUR;
export const LAST_CHANCE_MS = 6 * HOUR;
export const PAUSE_MIN_MS = 30_000;              // between two checkouts
export const PAUSE_MAX_MS = 90_000;

export const DONE = new Set(['claimed', 'owned']);
export const NOT_FOR_YOU = new Set(['notFreeHere', 'needsBaseGame']);
export const PROBLEMS = new Set(['userTimeout', 'stalled', 'failed']);

const time = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
};

// One list from the sources asked for your country ("here") and for the US
// ("base"; null when your country is the US). Each source is { feed, sales },
// and a source that failed is null, so "not in your list" is only concluded
// from a list that actually answered.
export function mergeCatalog({ here, base = null, addons = [] }) {
  const byKey = new Map();
  const put = (item, status, side) => {
    let merged = byKey.get(item.key);
    if (!merged) {
      merged = { ...item, status, sources: [], inHere: false, inBase: false };
      byKey.set(item.key, merged);
    } else if (status === 'current' && merged.status !== 'current') {
      merged.status = 'current';
      merged.start = item.start ?? null;
      merged.end = item.end ?? null;
    }
    if (!merged.sources.includes(item.source)) merged.sources.push(item.source);
    if (side === 'here') merged.inHere = true;
    else merged.inBase = true;
    if (!merged.end && item.end && merged.status === status) merged.end = item.end;
    if (!merged.image && item.image) merged.image = item.image;
    if (!merged.namespace && item.namespace) merged.namespace = item.namespace;
  };
  for (const [side, source] of [['here', here], ['base', base]]) {
    if (!source) continue;
    for (const item of source.feed?.current ?? []) put(item, 'current', side);
    for (const item of source.sales ?? []) put(item, 'current', side);
    for (const item of source.feed?.upcoming ?? []) put(item, 'upcoming', side);
  }
  for (const item of addons) put({ ...item, source: 'addon' }, 'current', 'here');

  const couldList = (source) => (source === 'feed' && here?.feed) || (source === 'sale' && here?.sales);
  return [...byKey.values()].map(({ inHere, inBase, ...item }) => {
    let freeHere;
    if (inHere || !base) freeHere = true;
    else freeHere = item.sources.some(couldList) ? false : null;
    return { ...item, freeHere, freeElsewhere: inBase && !inHere };
  });
}

function claimRank(item) {
  const kind = item.kind === 'dlc' ? 1 : 0;              // base games before DLC
  const where = item.freeHere === true ? 0 : item.freeHere === null ? 1 : 2;
  return kind * 10 + where;
}

// The games to open claim tabs for now, in order.
export function pickToClaim({ items, records = {}, now = new Date(), manual = false, onlyKeys = null, claimDlc = true, openKeys = new Set() }) {
  const t = now.getTime();
  const picked = [];
  for (const item of items ?? []) {
    if (item.status !== 'current' || item.noPage) continue;
    if (onlyKeys && !onlyKeys.includes(item.key)) continue;
    if (!onlyKeys && item.kind === 'dlc' && !claimDlc) continue;
    if (openKeys.has(item.key)) continue;
    const record = records[item.key];
    if (record && DONE.has(record.result)) continue;
    if (!manual) {
      const last = record?.lastTry ? time(record.lastTry) : NaN;
      const probeOnly = item.freeHere === false || (record && NOT_FOR_YOU.has(record.result));
      const wait = probeOnly ? PROBE_EVERY_MS : RETRY_AFTER_MS;
      if (Number.isFinite(last) && t - last < wait) continue;
    }
    picked.push(item);
  }
  return picked.sort((a, b) => claimRank(a) - claimRank(b));
}

// When to look again after the next drop: the earliest upcoming start (or the
// earliest end of this week's feed games), plus a few minutes.
export function nextDropAt(items, now = new Date()) {
  const t = now.getTime();
  const starts = (items ?? []).filter((i) => i.status === 'upcoming').map((i) => time(i.start));
  const ends = (items ?? []).filter((i) => i.status === 'current' && i.sources?.includes('feed')).map((i) => time(i.end));
  const next = Math.min(...[...starts, ...ends].filter((x) => Number.isFinite(x) && x > t));
  return Number.isFinite(next) ? new Date(next + DROP_DELAY_MS) : null;
}

// Right after a drop the feed can lag: a new game with no store page yet, or
// an announced game whose start has passed. Then look again in 15 minutes,
// for up to two hours.
export function needsDropRecheck(items, now = new Date()) {
  const t = now.getTime();
  return (items ?? []).some((i) => {
    const start = time(i.start);
    if (!Number.isFinite(start) || t - start >= DROP_RECHECK_WINDOW_MS || start > t) return false;
    return (i.status === 'current' && i.noPage) || i.status === 'upcoming';
  });
}

// Current items you could still claim (not done, not "not for you").
export function waitingItems(items, records = {}) {
  return (items ?? []).filter((i) => {
    if (i.status !== 'current' || i.noPage || i.freeHere === false) return false;
    const result = records[i.key]?.result;
    return !DONE.has(result) && !NOT_FOR_YOU.has(result);
  });
}

export function problemItems(items, records = {}) {
  return (items ?? []).filter((i) => i.status === 'current' && PROBLEMS.has(records[i.key]?.result));
}

// Free in other countries but not for you, and not announced yet.
export function elsewhereToNotify(items, records = {}, notified = {}) {
  return (items ?? []).filter((i) => i.status === 'current'
    && (i.freeHere === false || records[i.key]?.result === 'notFreeHere')
    && !DONE.has(records[i.key]?.result)
    && !notified[i.key]);
}

// Whether to (re)send the "log in to Epic" notification. `prev` is what the
// last decision stored; the answer's `next` is what to store now.
export function signedOutNotice({ waiting, prev = null, now = new Date() }) {
  if (!waiting?.length) return null;
  const t = now.getTime();
  const at = now.toISOString();
  const sig = waiting.map((i) => i.key).sort().join('|');
  const lastChance = waiting.some((i) => {
    const end = time(i.end);
    return Number.isFinite(end) && end - t <= LAST_CHANCE_MS;
  });
  if (!prev || prev.sig !== sig) {
    return { notify: true, lastChance, next: { at, sig, lastChanceSig: lastChance ? sig : null } };
  }
  if (lastChance && prev.lastChanceSig !== sig) {
    return { notify: true, lastChance: true, next: { ...prev, at, lastChanceSig: sig } };
  }
  if (!Number.isFinite(time(prev.at)) || t - time(prev.at) >= SIGNED_OUT_RENOTIFY_MS) {
    return { notify: true, lastChance, next: { ...prev, at } };
  }
  return { notify: false, lastChance, next: prev };
}

export function badgeFor({ runActive = false, login = null, waitingCount = 0, problems = 0, newClaims = 0 }) {
  if (runActive) return { text: '…', color: '#6b7280' };
  if ((login === false && waitingCount > 0) || problems > 0) return { text: '!', color: '#dc2626' };
  if (newClaims > 0) return { text: String(Math.min(newClaims, 99)), color: '#16a34a' };
  return { text: '', color: '#16a34a' };
}

export function randomPauseMs(random = Math.random) {
  return PAUSE_MIN_MS + Math.floor(random() * (PAUSE_MAX_MS - PAUSE_MIN_MS + 1));
}

// Your Epic account's country, guessed once: the time zone first (it says
// Brazil where a US English browser doesn't), then the browser's language.
const ZONE_TO_COUNTRY = {
  'America/Sao_Paulo': 'BR', 'America/Bahia': 'BR', 'America/Fortaleza': 'BR', 'America/Recife': 'BR',
  'America/Maceio': 'BR', 'America/Belem': 'BR', 'America/Araguaina': 'BR', 'America/Santarem': 'BR',
  'America/Manaus': 'BR', 'America/Boa_Vista': 'BR', 'America/Porto_Velho': 'BR', 'America/Cuiaba': 'BR',
  'America/Campo_Grande': 'BR', 'America/Rio_Branco': 'BR', 'America/Eirunepe': 'BR', 'America/Noronha': 'BR',
  'Europe/Lisbon': 'PT', 'Europe/London': 'GB', 'Europe/Madrid': 'ES', 'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE', 'Europe/Rome': 'IT', 'Europe/Warsaw': 'PL', 'Europe/Moscow': 'RU',
  'Europe/Istanbul': 'TR', 'Asia/Tokyo': 'JP', 'Asia/Seoul': 'KR', 'Asia/Shanghai': 'CN',
  'Asia/Kolkata': 'IN', 'Australia/Sydney': 'AU', 'America/Mexico_City': 'MX',
  'America/Argentina/Buenos_Aires': 'AR', 'America/Santiago': 'CL', 'America/Bogota': 'CO',
  'America/Lima': 'PE', 'America/Toronto': 'CA', 'America/Vancouver': 'CA',
};

export function guessCountry(timeZone, language) {
  if (ZONE_TO_COUNTRY[timeZone]) return ZONE_TO_COUNTRY[timeZone];
  const region = String(language ?? '').split('-')[1];
  return region && /^[A-Za-z]{2}$/.test(region) ? region.toUpperCase() : 'US';
}

export function countryName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

// The few fields a queued claim needs.
export function slimItem(item) {
  return { key: item.key, title: item.title, kind: item.kind, namespace: item.namespace ?? null };
}
