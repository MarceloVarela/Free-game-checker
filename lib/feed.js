// Epic's weekly free-games feed: what it lists for one country.
// Public JSON, fetched without cookies. Every item gets a product key
// ("p/<slug>" or "bundle/<slug>") that the rest of the extension uses as its id.

export const FEED_BASE = 'https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions';
export const STORE_ORIGIN = 'https://store.epicgames.com';
export const STORE_BASE = `${STORE_ORIGIN}/en-US`;
export const FREE_GAMES_HUB = `${STORE_BASE}/free-games`;

export function feedUrl(country) {
  const c = encodeURIComponent(country);
  return `${FEED_BASE}?locale=en-US&country=${c}&allowCountries=${c}`;
}

// A page slug is one path segment. Epic's feed carries junk in the same
// fields for games not revealed yet (the Holiday Sale's mystery games say
// "[]"), so anything that isn't slug-shaped means "no store page yet".
const SLUG_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function normalizeSlug(raw) {
  if (typeof raw !== 'string') return '';
  // "cardpocalypse/home" -> "cardpocalypse": /p/ takes one segment.
  const first = raw.trim().replace(/^\/+|\/+$/g, '').split('/')[0] ?? '';
  return SLUG_SHAPE.test(first) ? first : '';
}

function customAttribute(element, key) {
  const hit = (element.customAttributes ?? []).find((attr) => attr?.key === key);
  return hit?.value;
}

// The page mappings carry the bare slug; productSlug is a legacy path and the
// only one the holiday entries fill in.
export function resolveSlug(element) {
  const candidates = [
    ...(element.catalogNs?.mappings ?? []).map((m) => m?.pageSlug),
    ...(element.offerMappings ?? []).map((m) => m?.pageSlug),
    element.productSlug,
    customAttribute(element, 'com.epicgames.app.productSlug'),
  ];
  for (const candidate of candidates) {
    const slug = normalizeSlug(candidate);
    if (slug) return slug;
  }
  return '';
}

// game | dlc | bundle, from the offer type and the store categories.
export function kindOf(element) {
  const type = String(element.offerType ?? '').toUpperCase();
  const paths = (element.categories ?? []).map((c) => String(c?.path ?? ''));
  if (type === 'DLC' || type === 'ADD_ON' || paths.some((p) => p === 'addons' || p.startsWith('addons/'))) return 'dlc';
  if (type === 'BUNDLE' || paths.some((p) => p === 'bundles' || p.startsWith('bundles/'))) return 'bundle';
  return 'game';
}

export function productKey(kind, slug) {
  return `${kind === 'bundle' ? 'bundle' : 'p'}/${slug}`;
}

export function productUrl(key) {
  return `${STORE_BASE}/${key}`;
}

// Claim tabs load the page in English, whatever the account's language, so
// the content script can read Epic's labels ("Get", "Place Order", ...).
export function claimUrl(key) {
  return `${productUrl(key)}?lang=en-US`;
}

// "p/<slug>" or "bundle/<slug>" for a store product page, in any locale; null
// for anything else (the store's home page, the free-games hub, other hosts).
export function keyFromUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'store.epicgames.com') return null;
  const match = parsed.pathname.match(/^\/(?:[a-z]{2}(?:-[A-Za-z0-9]{2,4})?\/)?(p|bundle)\/([^/]+)/);
  if (!match) return null;
  const slug = normalizeSlug(decodeURIComponent(match[2]));
  return slug ? `${match[1]}/${slug}` : null;
}

function isHttps(url) {
  return typeof url === 'string' && url.startsWith('https://');
}

export function pickImage(element) {
  const images = element.keyImages ?? [];
  for (const type of ['OfferImageWide', 'DieselStoreFrontWide', 'Thumbnail', 'OfferImageTall']) {
    const hit = images.find((img) => img?.type === type && isHttps(img.url));
    if (hit) return hit.url;
  }
  return images.find((img) => isHttps(img?.url))?.url ?? '';
}

function titleKey(title) {
  return String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled';
}

// The fields every source fills in. An item with no store page keys on its
// title, so it can be listed but never opened in a claim tab.
export function describe(element, source) {
  const kind = kindOf(element);
  const slug = resolveSlug(element);
  const key = slug ? productKey(kind, slug) : `title/${titleKey(element.title)}`;
  return {
    key,
    title: String(element.title ?? '').trim() || '(untitled)',
    kind,
    url: slug ? productUrl(key) : FREE_GAMES_HUB,
    image: pickImage(element),
    noPage: !slug,
    namespace: null,
    source,
  };
}

function offersOf(groups) {
  return (groups ?? []).flatMap((group) => group?.promotionalOffers ?? []);
}

function isActive(offer, t) {
  const start = Date.parse(offer?.startDate);
  const end = Date.parse(offer?.endDate);
  return Number.isFinite(start) && Number.isFinite(end) && start <= t && t < end;
}

// What the feed says is free now and what it announces as free next. An
// element lands in one bucket only: during the weekly changeover Epic can
// report both offers for the same title.
export function parseFeed(json, now = new Date()) {
  const elements = json?.data?.Catalog?.searchStore?.elements;
  if (!Array.isArray(elements)) throw new Error("Epic's feed answered without a game list");
  const t = now.getTime();
  const current = [];
  const upcoming = [];
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue;
    const item = describe(element, 'feed');
    const live = offersOf(element.promotions?.promotionalOffers).find((offer) => isActive(offer, t));
    if (element.price?.totalPrice?.discountPrice === 0 && live) {
      current.push({ ...item, start: live.startDate, end: live.endDate });
      continue;
    }
    const next = offersOf(element.promotions?.upcomingPromotionalOffers).find(
      (offer) => offer?.discountSetting?.discountPercentage === 0 && Date.parse(offer?.endDate) > t,
    );
    if (next) upcoming.push({ ...item, start: next.startDate, end: next.endDate });
  }
  const currentKeys = new Set(current.map((item) => item.key));
  const currentTitles = new Set(current.map((item) => item.title));
  return {
    current,
    upcoming: upcoming.filter((item) => !currentKeys.has(item.key) && !currentTitles.has(item.title)),
  };
}

// fetch() with a deadline; the caller's own signal isn't needed here.
export async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchFeed(country, { fetchImpl = fetch, timeoutMs = 20_000, now = new Date() } = {}) {
  const response = await fetchWithTimeout(fetchImpl, feedUrl(country), { credentials: 'omit', cache: 'no-store' }, timeoutMs);
  if (!response.ok) throw new Error(`feed (${country}) answered HTTP ${response.status}`);
  return parseFeed(await response.json(), now);
}
