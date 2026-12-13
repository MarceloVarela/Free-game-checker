// What a store page is, in claim terms: the key of the item it shows, or null
// for any other page (a store's home page after you sign in, say). Shared by
// the background (is this tab on the item's page?) and the popup ("Claim the
// game in this tab").

import { keyFromUrl } from './feed.js';

export function pageKeyFor(store, url, current = null) {
  if (store === 'epic') return keyFromUrl(url);
  // Every GOG page can claim the running giveaway.
  if (store === 'gog') return current?.store === 'gog' ? current.key : null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (store === 'steam' && parsed.hostname === 'store.steampowered.com') {
    const match = parsed.pathname.match(/^\/(?:agecheck\/)?app\/(\d{1,10})(?:\/|$)/);
    return match ? `steam:app/${match[1]}` : null;
  }
  if (store === 'indiegala' && parsed.hostname === 'freebies.indiegala.com') {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9._-]{1,120})\/?$/);
    return match ? `indiegala:${match[1]}` : null;
  }
  return null;
}
