// The stores the extension knows: names, addresses, how each one claims.
// Kept free of chrome.* so the popup, the background and the tests share it.
//
// claim: 'auto'   - a background tab claims it (Epic, Steam, GOG, IndieGala);
//        'manual' - found and told, you claim it (Humble, Xbox: their checkout
//                   hasn't been seen with a real giveaway yet, so nothing clicks it).

export const STORE_ORDER = ['epic', 'steam', 'gog', 'indiegala', 'humble', 'xbox'];

export const STORES = Object.freeze({
  epic: {
    id: 'epic',
    name: 'Epic Games',
    short: 'Epic',
    claim: 'auto',
    hosts: ['store.epicgames.com'],
    home: 'https://store.epicgames.com/en-US/',
    login: 'https://www.epicgames.com/id/login?redirectUrl=https%3A%2F%2Fstore.epicgames.com%2Fen-US%2F',
    loginHint: 'Epic sends you back to the store after you sign in.',
  },
  steam: {
    id: 'steam',
    name: 'Steam',
    short: 'Steam',
    claim: 'auto',
    hosts: ['store.steampowered.com'],
    home: 'https://store.steampowered.com/',
    login: 'https://store.steampowered.com/login/',
    loginHint: 'Sign in on the Steam store page that opens.',
  },
  gog: {
    id: 'gog',
    name: 'GOG',
    short: 'GOG',
    claim: 'auto',
    hosts: ['www.gog.com'],
    home: 'https://www.gog.com/en/',
    // GOG's sign-in is a pop-up on its own pages: its home page has the button.
    login: 'https://www.gog.com/en/',
    loginHint: 'Use "Sign in" at the top of the GOG page that opens.',
  },
  indiegala: {
    id: 'indiegala',
    name: 'IndieGala',
    short: 'IndieGala',
    claim: 'auto',
    hosts: ['freebies.indiegala.com', 'www.indiegala.com'],
    home: 'https://freebies.indiegala.com/',
    login: 'https://www.indiegala.com/login',
    loginHint: 'Sign in on the IndieGala page that opens.',
  },
  humble: {
    id: 'humble',
    name: 'Humble',
    short: 'Humble',
    claim: 'manual',
    hosts: ['www.humblebundle.com'],
    home: 'https://www.humblebundle.com/store',
    login: 'https://www.humblebundle.com/login',
    loginHint: '',
  },
  xbox: {
    id: 'xbox',
    name: 'Xbox',
    short: 'Xbox',
    claim: 'manual',
    hosts: ['www.xbox.com'],
    home: 'https://www.xbox.com/',
    login: 'https://www.xbox.com/',
    loginHint: '',
  },
});

export function storeName(id) {
  return STORES[id]?.name ?? String(id);
}

// The store an https address belongs to, or null.
export function storeOfUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  return STORE_ORDER.find((id) => STORES[id].hosts.includes(parsed.hostname)) ?? null;
}

// Every key names its store: Epic's keep the shape they always had
// ("p/<slug>", "bundle/<slug>", "title/<...>"), the others are "<store>:<id>".
const KEY_SHAPES = {
  epic: /^(?:p|bundle)\/[A-Za-z0-9._-]+$/,
  steam: /^steam:app\/\d{1,10}$/,
  gog: /^gog:[A-Za-z0-9._-]{1,120}$/,
  indiegala: /^indiegala:[A-Za-z0-9._-]{1,120}$/,
  humble: /^humble:[A-Za-z0-9._-]{1,160}$/,
  xbox: /^xbox:[A-Z0-9]{12}$/,
};

export function storeOfKey(key) {
  const text = String(key ?? '');
  if (/^(?:p|bundle|title)\//.test(text)) return 'epic';
  const prefix = text.split(':')[0];
  return STORES[prefix] ? prefix : null;
}

// A key the popup may ask to claim (or mark done): its store's shape exactly.
export function isClaimableKey(key) {
  const store = storeOfKey(key);
  return Boolean(store && KEY_SHAPES[store]?.test(String(key)));
}

export function isAutoStore(id) {
  return STORES[id]?.claim === 'auto';
}

// The "free <thing>" an item is, for messages: "game", "DLC", "bundle".
export function kindWord(kind) {
  if (kind === 'dlc') return 'DLC';
  if (kind === 'bundle') return 'bundle';
  return 'game';
}
