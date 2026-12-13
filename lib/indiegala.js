// IndieGala: the freebies page (DRM-free games you add to your IndieGala
// library, newest first; 8 on the page on 2026-12-13). Fetched without
// cookies, read with the markup the page had then (and spin311 saw in Nov
// 2026): a card per game, .products-col-inner, with a.fit-click (the link),
// .product-title, and an image whose path carries the product's id:
// /imgs/devs/freebies/products/<uuid>/. The claim runs on the game's page
// (content/indiegala.js) and needs that id.

import { decodeEntities, fetchWithTimeout, isHttpsUrl } from './util.js';

export const FREEBIES_URL = 'https://freebies.indiegala.com/';
const PRODUCT_ID = /\/imgs\/devs\/freebies\/products\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

function slugOf(href) {
  const match = String(href).match(/^https:\/\/freebies\.indiegala\.com\/([A-Za-z0-9._-]{1,120})\/?$/);
  return match ? match[1] : null;
}

export function parseFreebies(html) {
  const page = String(html ?? '');
  const parts = page.split(/class="products-col-inner\b/).slice(1);
  if (!parts.length && !/freebies/i.test(page)) throw new Error("IndieGala's freebies page didn't load (the page changed?)");
  const items = [];
  const seen = new Set();
  for (const part of parts) {
    const anchor = part.match(/<a\b[^>]*\bclass="[^"]*\bfit-click\b[^"]*"[^>]*>/)?.[0] ?? '';
    const href = decodeEntities(anchor.match(/\bhref="([^"]+)"/)?.[1] ?? '');
    const slug = slugOf(href);
    if (!slug || seen.has(slug)) continue;
    const title = decodeEntities(part.match(/class="[^"]*\bproduct-title"[^>]*>([^<]*)</)?.[1] ?? '').trim();
    const image = decodeEntities(part.match(/\bdata-img-src="([^"]+)"/)?.[1] ?? '');
    const productId = image.match(PRODUCT_ID)?.[1]?.toLowerCase() ?? null;
    if (!title || !productId) continue;
    seen.add(slug);
    items.push({
      key: `indiegala:${slug}`,
      store: 'indiegala',
      title,
      kind: 'game',
      url: `https://freebies.indiegala.com/${slug}`,
      image: isHttpsUrl(image) ? image : '',
      productId,
      noPage: false,
      source: 'indiegala',
      start: null,
      end: null,
    });
  }
  return items;
}

export async function fetchIndieGalaFreebies({ fetchImpl = fetch, timeoutMs = 25_000 } = {}) {
  const response = await fetchWithTimeout(fetchImpl, FREEBIES_URL, { credentials: 'omit', cache: 'no-store' }, timeoutMs);
  if (!response.ok) throw new Error(`IndieGala's freebies page answered HTTP ${response.status}`);
  return parseFreebies(await response.text());
}
