// Epic's store search (GraphQL), for what the weekly feed doesn't list:
// - games and DLC a publisher put on a -100% sale for a while;
// - the free add-ons of a game the extension claimed.
// Sent without cookies. Epic's Cloudflare answers 403 to these requests from
// outside a browser. From the extension's worker they usually go through; if
// they get a 403 there too, the background asks again from an Epic tab
// (fetchViaStoreTab in background.js) by passing its own fetchImpl.

import { describe, fetchWithTimeout, normalizeSlug, resolveSlug } from './feed.js';

export const GRAPHQL_URL = 'https://store.epicgames.com/graphql';

const OFFER_FIELDS = `title id namespace offerType productSlug
        categories { path }
        offerMappings { pageSlug pageType }
        catalogNs { mappings(pageType: "productHome") { pageSlug } }
        keyImages { type url }`;

export const FREE_SALES_QUERY = `query searchStoreQuery($count: Int, $start: Int, $country: String!) {
  Catalog {
    searchStore(onSale: true, priceRange: "[0, 0]", count: $count, start: $start, sortBy: "currentPrice", sortDir: "ASC", country: $country) {
      elements {
        ${OFFER_FIELDS}
        price(country: $country) { totalPrice { discountPrice originalPrice } lineOffers { appliedRules { endDate } } }
        promotions { promotionalOffers { promotionalOffers { startDate endDate discountSetting { discountPercentage } } } }
      }
      paging { count total }
    }
  }
}`;

export const NAMESPACE_LOOKUP_QUERY = `query searchStoreQuery($keywords: String!, $country: String!) {
  Catalog {
    searchStore(keywords: $keywords, count: 20, country: $country) {
      elements {
        ${OFFER_FIELDS}
      }
    }
  }
}`;

export const FREE_ADDONS_QUERY = `query searchStoreQuery($namespace: String!, $country: String!) {
  Catalog {
    searchStore(namespace: $namespace, category: "addons", priceRange: "[0, 0]", count: 40, country: $country) {
      elements {
        ${OFFER_FIELDS}
        price(country: $country) { totalPrice { discountPrice originalPrice } }
      }
    }
  }
}`;

// Whole games and DLC. Never consumables, in-game currency, demos or extras.
const KEPT_TYPES = new Set(['BASE_GAME', 'BUNDLE', 'EDITION', 'DLC', 'ADD_ON']);
const ADDON_TYPES = new Set(['DLC', 'ADD_ON']);
const EXCLUDED_CATEGORY = /consumable|currency|virtual/i;
// Android and iOS product pages: the title, the platform, then a 6-character
// hash (spin311's finding). Mobile giveaways are out of scope.
const MOBILE_SLUG = /-(?:android|ios)-[0-9a-f]{6}$/i;
// The feed's own placeholder entries (the weekly game's "vaulted" card).
const PLACEHOLDER_CATEGORY = 'freegames/vaulted';

const SALES_PAGE_SIZE = 40;
const MAX_SALES_PAGES = 5;
export const MAX_ADDONS_PER_GAME = 10;

function hasExcludedCategory(element) {
  return (element.categories ?? []).some((c) => EXCLUDED_CATEGORY.test(String(c?.path ?? '')));
}

function isPlaceholder(element) {
  return (element.categories ?? []).some((c) => c?.path === PLACEHOLDER_CATEGORY) || element.offerType === 'OTHERS';
}

function realNamespace(element) {
  const ns = element.namespace;
  return typeof ns === 'string' && /^[A-Za-z0-9_-]{2,64}$/.test(ns) ? ns : null;
}

function firstPromotion(element) {
  return (element.promotions?.promotionalOffers ?? []).flatMap((g) => g?.promotionalOffers ?? [])[0] ?? null;
}

// One page of the -100% search: free right now, normally paid, a kept type,
// with a store page.
export function parseFreeSales(elements, now = new Date()) {
  const t = now.getTime();
  const items = [];
  for (const element of elements ?? []) {
    if (!element || !KEPT_TYPES.has(String(element.offerType ?? '').toUpperCase())) continue;
    if (hasExcludedCategory(element)) continue;
    const total = element.price?.totalPrice;
    if (!(total && total.discountPrice === 0 && Number(total.originalPrice) > 0)) continue;
    const slug = resolveSlug(element);
    if (!slug || MOBILE_SLUG.test(slug)) continue;
    const promo = firstPromotion(element);
    const end = promo?.endDate ?? element.price?.lineOffers?.[0]?.appliedRules?.[0]?.endDate ?? null;
    if (end && Date.parse(end) <= t) continue;
    const item = describe(element, 'sale');
    items.push({ ...item, kind: ADDON_TYPES.has(String(element.offerType).toUpperCase()) ? 'dlc' : item.kind, namespace: realNamespace(element), start: promo?.startDate ?? null, end });
  }
  return items;
}

// The namespace of the game whose page is `slug`, from a keyword search on its
// title. The feed's entries are placeholders sharing one namespace, so they
// don't count.
export function matchNamespace(elements, slug) {
  for (const element of elements ?? []) {
    if (!element || isPlaceholder(element)) continue;
    const slugs = [
      ...(element.catalogNs?.mappings ?? []).map((m) => m?.pageSlug),
      ...(element.offerMappings ?? []).map((m) => m?.pageSlug),
      element.productSlug,
    ].map(normalizeSlug);
    const ns = realNamespace(element);
    if (ns && slugs.includes(slug)) return ns;
  }
  return null;
}

// A game's add-ons that cost nothing for this country, at most
// MAX_ADDONS_PER_GAME of them.
export function parseFreeAddons(elements) {
  const items = [];
  for (const element of elements ?? []) {
    if (!element || !ADDON_TYPES.has(String(element.offerType ?? '').toUpperCase())) continue;
    if (hasExcludedCategory(element)) continue;
    if (element.price?.totalPrice?.discountPrice !== 0) continue;
    const slug = resolveSlug(element);
    if (!slug || MOBILE_SLUG.test(slug)) continue;
    const item = describe(element, 'addon');
    items.push({ ...item, kind: 'dlc', namespace: realNamespace(element), start: null, end: null });
    if (items.length >= MAX_ADDONS_PER_GAME) break;
  }
  return items;
}

async function graphql(fetchImpl, query, variables, timeoutMs) {
  const response = await fetchWithTimeout(fetchImpl, GRAPHQL_URL, {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }, timeoutMs);
  if (!response.ok) {
    const error = new Error(`store search answered HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  let json;
  try {
    json = await response.json();
  } catch {
    const error = new Error('store search answered with a page, not data (Cloudflare?)');
    error.status = 403;
    throw error;
  }
  const store = json?.data?.Catalog?.searchStore;
  if (!Array.isArray(store?.elements)) {
    throw new Error(`store search: ${json?.errors?.[0]?.message ?? 'no list in the answer'}`);
  }
  return store;
}

export async function fetchFreeSales(country, { fetchImpl = fetch, timeoutMs = 20_000, now = new Date() } = {}) {
  let elements = [];
  for (let page = 0; page < MAX_SALES_PAGES; page++) {
    const store = await graphql(fetchImpl, FREE_SALES_QUERY, { count: SALES_PAGE_SIZE, start: elements.length, country }, timeoutMs);
    elements = elements.concat(store.elements);
    const total = typeof store.paging?.total === 'number' ? store.paging.total : elements.length;
    if (store.elements.length === 0 || elements.length >= total) break;
  }
  return parseFreeSales(elements, now);
}

// { namespace, items }: namespace is null when the game wasn't found.
export async function fetchFreeAddons({ slug, title, namespace = null }, country, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  let ns = namespace;
  if (!ns) {
    const found = await graphql(fetchImpl, NAMESPACE_LOOKUP_QUERY, { keywords: title, country }, timeoutMs);
    ns = matchNamespace(found.elements, slug);
  }
  if (!ns) return { namespace: null, items: [] };
  const store = await graphql(fetchImpl, FREE_ADDONS_QUERY, { namespace: ns, country }, timeoutMs);
  return { namespace: ns, items: parseFreeAddons(store.elements) };
}
