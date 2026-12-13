// Xbox / Microsoft Store: games made free for a while (rare). xbox.com's own
// "on sale" list sorted by discount, so a 100%-off game comes first. The page
// is server-rendered with window.__PRELOADED_STATE__: core2.channels names
// the listed products in order, core2.products.productSummaries has each
// one's prices per SKU (listPrice, msrp, endDateUtc). Free to keep for a
// while = listPrice 0 with msrp above 0 (free-to-play games have msrp 0;
// Free Play Days aren't discounted at all).
//
// Some markets' pages come without the list filled in (pt-BR on 2026-12-13),
// so the US list is the fallback; the game's page shows your own price.
// Claiming stays yours: Microsoft's checkout hasn't been seen with a real
// giveaway, so the extension tells you and opens the page.

import { fetchWithTimeout, isHttpsUrl, jsonObjectAt, slugify } from './util.js';

const LOCALES = {
  US: 'en-US', CA: 'en-CA', GB: 'en-GB', IE: 'en-IE', AU: 'en-AU', NZ: 'en-NZ', IN: 'en-IN', ZA: 'en-ZA', SG: 'en-SG',
  BR: 'pt-BR', PT: 'pt-PT', ES: 'es-ES', MX: 'es-MX', AR: 'es-AR', CL: 'es-CL', CO: 'es-CO',
  FR: 'fr-FR', BE: 'fr-BE', CH: 'de-CH', DE: 'de-DE', AT: 'de-AT', IT: 'it-IT', NL: 'nl-NL', PL: 'pl-PL',
  CZ: 'cs-CZ', SK: 'sk-SK', HU: 'hu-HU', GR: 'el-GR', TR: 'tr-TR', RU: 'ru-RU', SE: 'sv-SE', NO: 'nb-NO',
  DK: 'da-DK', FI: 'fi-FI', IL: 'he-IL', SA: 'ar-SA', AE: 'ar-AE', JP: 'ja-JP', KR: 'ko-KR', TW: 'zh-TW', HK: 'zh-HK',
};
export const BASE_LOCALE = 'en-US';

export function localeFor(country) {
  return LOCALES[country] ?? BASE_LOCALE;
}

export function browseUrl(locale) {
  return `https://www.xbox.com/${locale}/games/browse?Price=OnSale&orderby=DiscountPercentage+desc`;
}

export function productUrl(locale, title, productId) {
  return `https://www.xbox.com/${locale}/games/store/${slugify(title)}/${productId}`;
}

export function parsePreloadedState(html) {
  const page = String(html ?? '');
  const marker = page.indexOf('__PRELOADED_STATE__');
  if (marker < 0) throw new Error("xbox.com's page has no preloaded state (the page changed)");
  const start = page.indexOf('{', marker);
  return jsonObjectAt(page, start);
}

// "12/16/2026 23:59:59" (UTC) -> ISO; the far-future "no end" -> null.
export function parseEndDate(text) {
  const m = String(text ?? '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, month, day, year, h, min, s] = m.map(Number);
  if (year >= 9000) return null;
  return new Date(Date.UTC(year, month - 1, day, h, min, s)).toISOString();
}

// { loaded, items }: loaded is false when the page came without the list.
export function parseDeals(state, locale, now = new Date()) {
  const channels = Object.values(state?.core2?.channels?.channelData ?? {});
  const channel = channels.find((c) => c?.type === 2 && Array.isArray(c?.data?.products));
  if (!channel) return { loaded: false, items: [] };
  const summaries = state?.core2?.products?.productSummaries ?? {};
  const items = [];
  for (const { productId } of channel.data.products) {
    if (!/^[A-Z0-9]{12}$/.test(String(productId))) continue;
    const s = summaries[productId];
    if (!s) continue;
    const prices = s.specificPrices?.purchaseable ?? [];
    const free = prices.find((p) => p?.listPrice === 0 && Number(p?.msrp) > 0);
    if (!free) continue;
    const end = parseEndDate(free.endDateUtc);
    if (end && Date.parse(end) <= now.getTime()) continue;
    const title = String(s.title ?? '').trim() || productId;
    const image = [s.images?.boxArt?.url, s.images?.poster?.url, s.images?.superHeroArt?.url].find(isHttpsUrl) ?? '';
    items.push({
      key: `xbox:${productId}`,
      store: 'xbox',
      title,
      kind: s.productKind && s.productKind !== 'Game' ? 'dlc' : 'game',
      url: productUrl(locale, title, productId),
      image,
      noPage: false,
      source: 'xbox',
      start: null,
      end,
      productId,
    });
  }
  return { loaded: true, items };
}

async function fetchDeals(fetchImpl, locale, timeoutMs, now) {
  const response = await fetchWithTimeout(fetchImpl, browseUrl(locale), { credentials: 'omit', cache: 'no-store' }, timeoutMs);
  if (!response.ok) throw new Error(`xbox.com (${locale}) answered HTTP ${response.status}`);
  return parseDeals(parsePreloadedState(await response.text()), locale, now);
}

export async function fetchXboxFree(country, { fetchImpl = fetch, timeoutMs = 25_000, now = new Date() } = {}) {
  const locale = localeFor(country);
  const mine = await fetchDeals(fetchImpl, locale, timeoutMs, now);
  if (mine.loaded) return mine.items;
  if (locale === BASE_LOCALE) throw new Error("xbox.com's sale list came back empty-handed");
  const base = await fetchDeals(fetchImpl, BASE_LOCALE, timeoutMs, now);
  if (!base.loaded) throw new Error("xbox.com's sale list came back empty-handed");
  // Found in the US list: the link opens your own market's page.
  return base.items.map((item) => ({ ...item, url: productUrl(locale, item.title, item.productId), note: 'seen in the US list' }));
}
