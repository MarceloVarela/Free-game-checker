// content/store-logic.js: what Steam, GOG and IndieGala pages and answers
// mean, checked without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../content/store-logic.js';

const FGL = globalThis.FGL;
const text = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

// A tiny stand-in for the few DOM calls the readers make.
function fakeDoc(map) {
  const node = (spec) => spec && {
    getAttribute: (name) => spec.attrs?.[name] ?? null,
    textContent: spec.text ?? '',
    querySelector: (sel) => node(spec.children?.[sel]),
    closest: (sel) => node(spec.parents?.[sel]),
  };
  return {
    querySelector: (sel) => node(map[sel]),
    querySelectorAll: (sel) => (map[`all:${sel}`] ?? []).map(node),
  };
}

test('Steam sign-in: from the header, unknown without it', () => {
  assert.equal(FGL.readSteamLogin(fakeDoc({ '#global_actions': { children: { '#account_pulldown': {} } } })), true);
  assert.equal(FGL.readSteamLogin(fakeDoc({ '#global_actions': { children: {} } })), false);
  assert.equal(FGL.readSteamLogin(fakeDoc({})), null);
});

test('Steam: only the free-license form counts, never the cart form', () => {
  assert.ok(FGL.isFreeLicenseAction('https://store.steampowered.com/freelicense/addfreelicense/'));
  assert.ok(FGL.isFreeLicenseAction('/freelicense/addfreelicense/'));
  assert.ok(!FGL.isFreeLicenseAction('https://store.steampowered.com/cart/addtocart?redirect=1'));
  assert.ok(!FGL.isFreeLicenseAction('https://evil.example/freelicense/addfreelicense/'));
});

test('Steam page: Dying Light - Hellraid as seen on 2026-12-13 (a free form and a paid bundle form)', () => {
  const doc = fakeDoc({
    'all:form[name^="add_to_cart_"]': [
      { attrs: { name: 'add_to_cart_1963242', action: 'https://store.steampowered.com/freelicense/addfreelicense/' },
        parents: { '.game_area_purchase_game': { children: { '[data-discount]': { attrs: { 'data-discount': '100' } } } } } },
      { attrs: { name: 'add_to_cart_1265945', action: 'https://store.steampowered.com/cart/addtocart?redirect=1' },
        parents: { '.game_area_purchase_game': { children: { '[data-discount]': { attrs: { 'data-discount': '80' } } } } } },
    ],
    'all:.game_area_purchase_game .game_purchase_price, .game_area_purchase_game .discount_final_price': [{ text: 'R$ 24,99' }, { text: 'Free' }],
    '.game_area_dlc_bubble': {},
  });
  const snap = FGL.snapshotSteam(doc, '/app/1300710/');
  assert.deepEqual(snap, { path: '/app/1300710/', ageCheck: false, owned: false, dlc: true, freeForms: [{ subId: 1963242, discount: '100' }], priceLabels: ['R$ 24,99'] });
  assert.deepEqual(FGL.decideSteam(snap), { kind: 'free', subId: 1963242 });
});

test('Steam decisions: age check, owned, priced, nothing, another page', () => {
  const base = { path: '/app/1/', ageCheck: false, owned: false, dlc: false, freeForms: [], priceLabels: [] };
  assert.equal(FGL.decideSteam({ ...base, path: '/agecheck/app/1/', ageCheck: true }).kind, 'ageCheck');
  assert.equal(FGL.decideSteam({ ...base, owned: true, freeForms: [{ subId: 2, discount: '100' }] }).kind, 'owned');
  assert.deepEqual(FGL.decideSteam({ ...base, priceLabels: ['R$ 29,99'] }), { kind: 'priced', label: 'R$ 29,99' });
  assert.equal(FGL.decideSteam(base).kind, 'none');
  assert.equal(FGL.decideSteam({ ...base, path: '/' }).kind, 'notApp');
});

test('Steam library: the app or the package, signed out means nothing owned', () => {
  assert.equal(FGL.steamOwns('{"rgOwnedApps":[10,1300710],"rgOwnedPackages":[]}', 1300710, 1963242), true);
  assert.equal(FGL.steamOwns('{"rgOwnedApps":[],"rgOwnedPackages":[1963242]}', 1300710, 1963242), true);
  assert.equal(FGL.steamOwns('{"rgOwnedApps":[],"rgOwnedPackages":[]}', 1, 2), false);
  assert.equal(FGL.steamOwns('<html>', 1, 2), null);
});

test('GOG status and claim answers', () => {
  assert.deepEqual(FGL.gogStatus(401, '{"message":"Unauthorized"}'), { login: false, claimed: null, running: null });
  assert.deepEqual(FGL.gogStatus(404, ''), { login: true, claimed: null, running: false });
  assert.deepEqual(FGL.gogStatus(200, '{"isClaimed":true}'), { login: true, claimed: true, running: true });
  assert.deepEqual(FGL.gogStatus(500, ''), { login: null, claimed: null, running: null });
  assert.deepEqual(FGL.gogClaimAnswer(200, '{}'), { outcome: 'claimed' });
  assert.deepEqual(FGL.gogClaimAnswer(200, '{"message":"Already claimed"}'), { outcome: 'owned' });
  assert.deepEqual(FGL.gogClaimAnswer(401, ''), { outcome: 'signedOut' });
  assert.equal(FGL.gogClaimAnswer(200, '{"message":"Giveaway has ended"}').outcome, 'failed');
  assert.match(FGL.gogClaimAnswer(500, 'oops').detail, /500/);
});

test('IndieGala sign-in on both hosts', () => {
  assert.equal(FGL.readIndieGalaLogin(fakeDoc({ '.header-top-user': { children: { '.header-top-notlogged': {} } } })), false);
  assert.equal(FGL.readIndieGalaLogin(fakeDoc({ '.header-top-user': { children: {} } })), true);
  assert.equal(FGL.readIndieGalaLogin(fakeDoc({ '#main-menu-user > .logged': {} })), true);
  assert.equal(FGL.readIndieGalaLogin(fakeDoc({})), null, 'www.indiegala.com says nothing until its script ran');
});

test('IndieGala product id: the real page carries two ids; the right one wins', () => {
  const page = text('indiegala-product-2026-12-13.html');
  assert.equal(FGL.indieGalaProductId(page, '9303ce41-bad2-40e2-8b3f-728d85fcb2dc'), '9303ce41-bad2-40e2-8b3f-728d85fcb2dc');
  assert.equal(FGL.indieGalaProductId(page, null), '9303ce41-bad2-40e2-8b3f-728d85fcb2dc', "the page's own og:image");
  assert.equal(FGL.indieGalaProductId(page, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), '9303ce41-bad2-40e2-8b3f-728d85fcb2dc', 'a list id the page lacks loses');
  assert.equal(FGL.indieGalaProductId('<html></html>', null), null);
});

test('IndieGala claim answers', () => {
  assert.deepEqual(FGL.indieGalaClaimAnswer(200, '{"status":"ok","code":""}'), { outcome: 'claimed' });
  assert.deepEqual(FGL.indieGalaClaimAnswer(200, '{"status":"added","code":"e300"}'), { outcome: 'owned' });
  assert.deepEqual(FGL.indieGalaClaimAnswer(200, '{"status":"login","code":"e100"}'), { outcome: 'signedOut' });
  assert.equal(FGL.indieGalaClaimAnswer(500, 'boom').outcome, 'failed');
});
