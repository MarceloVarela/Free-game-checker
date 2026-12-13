// Steam: games and DLC that are free to keep for a while (-100%).
// Steam's own store search, asked without cookies: specials=1 (discounted)
// and maxprice=free together list only paid things made free, so free-to-play
// games, demos and free weekends (play, not keep) never show up. Two lists,
// so each item knows whether it's a game (category 998) or DLC (category 21).

import { decodeEntities, fetchWithTimeout } from './util.js';

export const STORE_ORIGIN = 'https://store.steampowered.com';
const CATEGORIES = { game: 998, dlc: 21 };
const PAGE_SIZE = 50;

export function searchUrl(country, category) {
  const params = new URLSearchParams({
    query: '', start: '0', count: String(PAGE_SIZE), maxprice: 'free', specials: '1',
    infinite: '1', l: 'english', category1: String(category),
  });
  if (/^[A-Z]{2}$/.test(country ?? '')) params.set('cc', country.toLowerCase());
  return `${STORE_ORIGIN}/search/results/?${params}`;
}

export function appUrl(appId) {
  return `${STORE_ORIGIN}/app/${appId}/`;
}

function attr(attrs, name) {
  const match = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return match ? decodeEntities(match[1]) : '';
}

// The rows of one answer's results_html: only app pages that cost nothing
// now and something normally.
export function parseSearchResults(html, kind) {
  if (typeof html !== 'string') throw new Error("Steam's search answered without a result list");
  const items = [];
  const seen = new Set();
  const row = /<a\s([^>]*\bsearch_result_row\b[^>]*)>([\s\S]*?)<\/a>/g;
  for (let match = row.exec(html); match; match = row.exec(html)) {
    const [, attrs, body] = match;
    const href = attr(attrs, 'href');
    const appMatch = href.match(/^https:\/\/store\.steampowered\.com\/app\/(\d+)\//);
    if (!appMatch) continue;
    const appId = appMatch[1];
    const discount = body.match(/\bdata-discount="(\d+)"/)?.[1];
    const finalPrice = body.match(/\bdata-price-final="(\d+)"/)?.[1];
    if (discount !== '100' || finalPrice !== '0') continue;
    if (seen.has(appId)) continue;
    seen.add(appId);
    const title = decodeEntities(body.match(/<span class="title">([\s\S]*?)<\/span>/)?.[1] ?? '').trim();
    const image = body.match(/<img[^>]*\bsrc="(https:\/\/[^"]+)"/)?.[1] ?? '';
    items.push({
      key: `steam:app/${appId}`,
      store: 'steam',
      title: title || `Steam app ${appId}`,
      kind,
      url: appUrl(appId),
      image: decodeEntities(image),
      appId: Number(appId),
      noPage: false,
      source: 'steam',
      start: null,
      end: null,
    });
  }
  return items;
}

async function fetchList(fetchImpl, country, kind, timeoutMs) {
  const response = await fetchWithTimeout(fetchImpl, searchUrl(country, CATEGORIES[kind]), { credentials: 'omit', cache: 'no-store' }, timeoutMs);
  if (!response.ok) throw new Error(`Steam's search answered HTTP ${response.status}`);
  const json = await response.json();
  if (json?.success !== 1 && json?.success !== true) throw new Error("Steam's search didn't succeed");
  return parseSearchResults(json.results_html, kind);
}

export async function fetchSteamFree(country, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const [games, dlc] = await Promise.all([
    fetchList(fetchImpl, country, 'game', timeoutMs),
    fetchList(fetchImpl, country, 'dlc', timeoutMs),
  ]);
  const gameIds = new Set(games.map((item) => item.key));
  return [...games, ...dlc.filter((item) => !gameIds.has(item.key))];
}
