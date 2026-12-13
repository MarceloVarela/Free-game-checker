// What Steam, GOG and IndieGala pages and answers say, read without
// chrome.* calls so node --test can check the decisions (globalThis.FGL).
//
// When a store changes its pages, the fix almost always belongs here. Each
// reading is noted with where it came from: spin311's live findings (Nov-Dec
// 2026) and this extension's own look at the pages on 2026-12-13.
(function (root) {
  'use strict';

  // ---------- Steam ----------

  // #global_actions is on every store page; #account_pulldown sits inside it
  // only for a signed-in session. No container: not a rendered header (yet).
  function readSteamLogin(doc) {
    const actions = doc.querySelector('#global_actions');
    if (!actions) return null;
    return Boolean(actions.querySelector('#account_pulldown'));
  }

  // "Add to Account" for a free-to-keep package is addToCart(<subid>), which
  // submits form[name="add_to_cart_<subid>"] to /freelicense/addfreelicense/
  // (seen 2026-12-13 on Dying Light - Hellraid's page). A paid package's form
  // goes to /cart/addtocart instead and is never sent.
  const FREE_LICENSE = /^(?:https:\/\/store\.steampowered\.com)?\/freelicense\/addfreelicense\/?(?:\?|$)/;

  function isFreeLicenseAction(action) {
    return FREE_LICENSE.test(String(action ?? ''));
  }

  function snapshotSteam(doc, path) {
    const freeForms = [];
    for (const form of doc.querySelectorAll('form[name^="add_to_cart_"]')) {
      const action = form.getAttribute('action') ?? '';
      const subId = form.getAttribute('name').slice('add_to_cart_'.length);
      if (!/^\d{1,10}$/.test(subId) || !isFreeLicenseAction(action)) continue;
      const block = form.closest('.game_area_purchase_game');
      const discount = block?.querySelector('[data-discount]')?.getAttribute('data-discount') ?? null;
      freeForms.push({ subId: Number(subId), discount });
    }
    const priceLabels = [...doc.querySelectorAll('.game_area_purchase_game .game_purchase_price, .game_area_purchase_game .discount_final_price')]
      .map((el) => String(el.textContent ?? '').replace(/\s+/g, ' ').trim())
      .filter((text) => text && !/^free/i.test(text));
    return {
      path: String(path ?? ''),
      ageCheck: /^\/agecheck\//.test(String(path ?? '')),
      owned: Boolean(doc.querySelector('.game_area_already_owned')),
      dlc: Boolean(doc.querySelector('.game_area_dlc_bubble')),
      freeForms,
      priceLabels,
    };
  }

  function decideSteam(snap) {
    if (snap.ageCheck) return { kind: 'ageCheck' };
    if (!/^\/app\/\d+/.test(snap.path)) return { kind: 'notApp' };
    if (snap.owned) return { kind: 'owned' };
    if (snap.freeForms.length) {
      const best = [...snap.freeForms].sort((a, b) => (b.discount === '100') - (a.discount === '100'))[0];
      return { kind: 'free', subId: best.subId };
    }
    if (snap.priceLabels.length) return { kind: 'priced', label: snap.priceLabels[0] };
    return { kind: 'none' };
  }

  // /dynamicstore/userdata/ (Steam's own "In Library" source): the signed-in
  // account's apps and packages. Signed out, both lists are empty.
  function steamOwns(body, appId, subId) {
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      return null;
    }
    const apps = json?.rgOwnedApps;
    const packages = json?.rgOwnedPackages;
    if (!Array.isArray(apps) && !Array.isArray(packages)) return null;
    return (Array.isArray(apps) && apps.includes(Number(appId))) || (Array.isArray(packages) && packages.includes(Number(subId)));
  }

  // ---------- GOG ----------

  // /giveaway/status from a gog.com page: 401 only when signed out (also
  // with no giveaway running: checked 2026-12-13), 404 while none runs,
  // otherwise {"isClaimed": bool}.
  function gogStatus(status, body) {
    if (status === 401 || status === 403) return { login: false, claimed: null, running: null };
    if (status === 404) return { login: true, claimed: null, running: false };
    if (status < 200 || status >= 300) return { login: null, claimed: null, running: null };
    try {
      const json = JSON.parse(body || '{}');
      return { login: true, claimed: json?.isClaimed === true, running: true };
    } catch {
      return { login: true, claimed: null, running: true };
    }
  }

  // /giveaway/claim (a GET, as a browser visit is): {} = claimed,
  // {"message":"Already claimed"}, 401/403 = signed out.
  function gogClaimAnswer(status, body) {
    if (status === 401 || status === 403) return { outcome: 'signedOut' };
    let json = null;
    try {
      json = body && String(body).trim() ? JSON.parse(body) : {};
    } catch {
      json = null;
    }
    const message = typeof json?.message === 'string' ? json.message.trim() : '';
    if (status >= 200 && status < 300 && json && typeof json === 'object' && Object.keys(json).length === 0) return { outcome: 'claimed' };
    if (/already\s+claimed/i.test(message)) return { outcome: 'owned' };
    if (status === 404 || /ended|expired/i.test(message)) return { outcome: 'failed', detail: 'GOG says the giveaway has ended' };
    return { outcome: 'failed', detail: `GOG answered ${status}${message ? `: ${message}` : ''}` };
  }

  // ---------- IndieGala ----------

  // freebies.indiegala.com: .header-top-user on every page, with a
  // .header-top-notlogged inside when signed out. www.indiegala.com: only a
  // #main-menu-user > .logged counts (its script swaps it in after loading).
  function readIndieGalaLogin(doc) {
    const user = doc.querySelector('.header-top-user');
    if (user) return !user.querySelector('.header-top-notlogged');
    return doc.querySelector('#main-menu-user > .logged') ? true : null;
  }

  const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

  // The freebie's product id. A page can carry another product's image too
  // (seen 2026-12-13: two ids on My Darkest Witch's page), so the id the list
  // gave wins when the page has it; then the page's own og:image and its
  // gala_page_id, never just the first image.
  function indieGalaProductId(html, expected) {
    const page = String(html ?? '');
    const want = String(expected ?? '').toLowerCase();
    if (new RegExp(`^${UUID}$`).test(want) && page.toLowerCase().includes(want)) return want;
    const og = page.match(new RegExp(`<meta[^>]+products/(${UUID})/[^>]*property="og:image"`, 'i'))
      ?? page.match(new RegExp(`<meta[^>]+property="og:image"[^>]+products/(${UUID})/`, 'i'));
    if (og) return og[1].toLowerCase();
    const pageId = page.match(new RegExp(`gala_page_id\\s*=\\s*['"](${UUID})['"]`, 'i'));
    return pageId ? pageId[1].toLowerCase() : null;
  }

  // The add-to-library answer (spin311, checked live Dec 2026): {"status":"ok"}
  // = claimed, "added" = already yours, "login" = signed out (all HTTP 200).
  function indieGalaClaimAnswer(status, body) {
    if (status === 401 || status === 403) return { outcome: 'signedOut' };
    let json = null;
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
    if (status >= 200 && status < 300) {
      if (json?.status === 'ok') return { outcome: 'claimed' };
      if (json?.status === 'added') return { outcome: 'owned' };
      if (json?.status === 'login') return { outcome: 'signedOut' };
    }
    const said = json ? JSON.stringify(json).slice(0, 80) : String(body ?? '').replace(/\s+/g, ' ').slice(0, 80);
    return { outcome: 'failed', detail: `IndieGala answered ${status}: ${said}` };
  }

  root.FGL = {
    readSteamLogin, isFreeLicenseAction, snapshotSteam, decideSteam, steamOwns,
    gogStatus, gogClaimAnswer,
    readIndieGalaLogin, indieGalaProductId, indieGalaClaimAnswer,
  };
})(globalThis);
