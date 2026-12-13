// Humble: games its store made free for a while. Humble's own store search,
// sorted by discount so a 100%-off item comes first. The answer's shape is
// the one several public tools read: results[] with human_name, human_url,
// current_price / full_price ({amount} now, [amount, currency] in older
// answers) and sale_end (Unix seconds).
//
// Humble's Cloudflare refuses plain scripts (seen 2026-12-13); from Chrome it
// answers. If it refuses the extension too, the background asks again from a
// Humble tab (see fetchViaStoreTab in background.js).
//
// Claiming stays yours: Humble's free checkout hasn't been seen with a real
// giveaway, so the extension tells you and opens the page instead of clicking.

import { decodeEntities, fetchWithTimeout, isHttpsUrl } from './util.js';

export const SEARCH_URL = 'https://www.humblebundle.com/store/api/search?sort=discount&filter=onsale&request=1&page_size=20&page=0';

function amountOf(price) {
  if (Array.isArray(price)) return Number(price[0]);
  if (price && typeof price === 'object') return Number(price.amount);
  return Number(price);
}

function endOf(saleEnd) {
  const n = Number(saleEnd);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? n * 1000 : n;
  // Humble marks "no end" with a far-future date.
  return ms > Date.UTC(2100, 0, 1) ? null : new Date(ms).toISOString();
}

export function parseHumbleSearch(json, now = new Date()) {
  const results = json?.results;
  if (!Array.isArray(results)) throw new Error("Humble's store search answered without a result list");
  const items = [];
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    const current = amountOf(r.current_price);
    const full = amountOf(r.full_price);
    if (current !== 0 || !(full > 0)) continue;
    const path = String(r.human_url ?? '');
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(path)) continue;
    const end = endOf(r.sale_end);
    if (end && Date.parse(end) <= now.getTime()) continue;
    const image = [r.standard_carousel_image, r.featured_image_small, r.large_capsule, r.icon]
      .map((u) => decodeEntities(u ?? '')).find(isHttpsUrl) ?? '';
    items.push({
      key: `humble:${path}`,
      store: 'humble',
      title: decodeEntities(String(r.human_name ?? '')).trim() || path,
      kind: /dlc/i.test(String(r.content_type ?? r.type ?? '')) ? 'dlc' : 'game',
      url: `https://www.humblebundle.com/store/${path}`,
      image,
      noPage: false,
      source: 'humble',
      start: null,
      end,
    });
  }
  return items;
}

export async function fetchHumbleFree({ fetchImpl = fetch, timeoutMs = 20_000, now = new Date() } = {}) {
  const response = await fetchWithTimeout(fetchImpl, SEARCH_URL, {
    credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' },
  }, timeoutMs);
  if (!response.ok) {
    const error = new Error(`Humble's store search answered HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  let json;
  try {
    json = await response.json();
  } catch {
    const error = new Error("Humble's store search answered with a page, not data (Cloudflare?)");
    error.status = 403;
    throw error;
  }
  return parseHumbleSearch(json, now);
}
