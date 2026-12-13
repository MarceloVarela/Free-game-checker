// GOG: the giveaway on its home page (a few a year, a game for ~48 h).
// The server-rendered home page embeds its sections as JSON in
// <script id="gogcom-store-state">: the page entry lists the sections, and a
// GIVEAWAY_SECTION's own entry holds the product and the end date (spin311's
// live finding, Nov 2026; the page still has that shape on 2026-12-13).
// Fetched without cookies: the giveaway is public, only claiming needs you.
// The claim itself runs in a gog.com tab (content/gog.js).

import { fetchWithTimeout, isHttpsUrl } from './util.js';

export const HOME_URL = 'https://www.gog.com/en/';

const STATE = /<script id="gogcom-store-state" type="application\/json">([\s\S]*?)<\/script>/;
const GIVEAWAY = 'GIVEAWAY_SECTION';

const pathOf = (key) => String(key).split('?')[0];
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
const text = (value) => (typeof value === 'string' ? value.trim() : '');

function titleFromSlug(slug) {
  return slug.split(/[_-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function cleanImage(url) {
  const plain = text(url).replace(/_?\{formatter\}/g, '');
  const full = plain.startsWith('//') ? `https:${plain}` : plain;
  return isHttpsUrl(full) ? full : '';
}

function isoOrNull(value) {
  const t = Date.parse(text(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// The running giveaway as an item, or null when there's none. Throws when
// the page no longer carries what this reads, so a change shows up as an
// error in the log instead of a silent "no giveaway".
export function parseGiveaway(html, now = new Date()) {
  const match = STATE.exec(String(html ?? ''));
  if (!match) throw new Error("GOG's home page has no store state (the page changed)");
  const state = asObject(JSON.parse(match[1]));
  if (!state) throw new Error("GOG's store state isn't an object");
  let sections = null;
  for (const [key, entry] of Object.entries(state)) {
    if (/\/v1\/pages\/[^/]+$/.test(pathOf(key)) && Array.isArray(entry?.body?.sections)) {
      sections = entry.body.sections;
      break;
    }
  }
  if (!sections) throw new Error("GOG's home page lists no sections (the page changed)");
  const section = sections.find((s) => s?.sectionType === GIVEAWAY);
  if (!section) return null;
  const entryKey = Object.keys(state).find((k) => pathOf(k).endsWith(`/sections/${section.sectionId}`));
  const properties = asObject(state[entryKey]?.body?.properties);
  if (!properties) throw new Error("GOG's home page lists a giveaway without its data (the page changed)");
  const product = asObject(properties.product);
  if (!product) return null;
  const end = isoOrNull(properties.endDate);
  if (end && Date.parse(end) <= now.getTime()) return null;
  const slug = text(product.slug);
  if (slug && !/^[A-Za-z0-9._-]{1,120}$/.test(slug)) return null;
  const title = text(product.title) || (slug ? titleFromSlug(slug) : '');
  if (!title) return null;
  return {
    key: `gog:${slug || 'giveaway'}`,
    store: 'gog',
    title,
    kind: 'game',
    url: slug ? `https://www.gog.com/en/game/${slug}` : HOME_URL,
    image: cleanImage(product.coverHorizontal) || cleanImage(product.image),
    noPage: false,
    source: 'gog',
    start: isoOrNull(properties.startDate),
    end,
  };
}

export async function fetchGogGiveaway({ fetchImpl = fetch, timeoutMs = 25_000, now = new Date() } = {}) {
  const response = await fetchWithTimeout(fetchImpl, HOME_URL, { credentials: 'omit', cache: 'no-store' }, timeoutMs);
  if (!response.ok) throw new Error(`GOG's home page answered HTTP ${response.status}`);
  const giveaway = parseGiveaway(await response.text(), now);
  return giveaway ? [giveaway] : [];
}
