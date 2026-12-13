import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../content/page-logic.js';

const { classifyPage, isSettled, nextCheckoutStep, describe } = globalThis.EFG;

const page = (extra = {}) => ({
  loginAttr: 'true', securityCheck: false, gateText: null, gateLoading: false,
  buyLabels: [], baseGameNotice: false, title: 'A game', ...extra,
});

test('"Get" for a signed-in account is ready to click', () => {
  const state = classifyPage(page({ buyLabels: ['get', 'add to cart'] }));
  assert.deepEqual(state, { kind: 'get', loginKnown: true });
  assert.equal(isSettled(state), true);
});

test('"Get" while the header has not said who is signed in waits', () => {
  const state = classifyPage(page({ loginAttr: null, buyLabels: ['get'] }));
  assert.equal(state.kind, 'get');
  assert.equal(isSettled(state), false);
});

test('signed out wins over "Get" (it would only lead to the sign-in page)', () => {
  assert.equal(classifyPage(page({ loginAttr: 'false', buyLabels: ['get'] })).kind, 'signedOut');
});

test('the security check wins over everything', () => {
  assert.equal(classifyPage(page({ securityCheck: true, loginAttr: 'false' })).kind, 'securityCheck');
});

test('owned, priced, region gate, other gates', () => {
  assert.equal(classifyPage(page({ buyLabels: ['in library'] })).kind, 'owned');
  assert.deepEqual(classifyPage(page({ buyLabels: ['buy now', 'add to cart'] })), { kind: 'priced', label: 'buy now' });
  assert.equal(classifyPage(page({ gateText: 'Skull and Bones This content is currently unavailable in your platform or region.' })).kind, 'regionGate');
  const gate = classifyPage(page({ gateText: 'Skull and Bones Enter your date of birth to continue' }));
  assert.equal(gate.kind, 'gate');
  assert.equal(isSettled(gate), true);
});

test('a game with an owned add-on still shows its own "Get"', () => {
  assert.equal(classifyPage(page({ buyLabels: ['in library', 'get'] })).kind, 'get');
});

test('DLC without its base game', () => {
  assert.equal(classifyPage(page({ buyLabels: ['requires base game'] })).kind, 'needsBaseGame');
  assert.equal(classifyPage(page({ baseGameNotice: true })).kind, 'needsBaseGame');
});

test('still loading, nothing yet, or an unknown label: keep waiting', () => {
  for (const snap of [page({ gateLoading: true }), page({ buyLabels: ['loading'] }), page(), page({ buyLabels: ['coming soon'] })]) {
    assert.equal(isSettled(classifyPage(snap)), false);
  }
  assert.deepEqual(classifyPage(page({ buyLabels: ['coming soon'] })), { kind: 'otherButton', label: 'coming soon' });
  assert.equal(classifyPage(page()).kind, 'unknown');
});

test('describe reads well in the activity log', () => {
  assert.equal(describe({ kind: 'priced', label: 'buy now' }), 'a price instead of "Get" ("buy now")');
  assert.match(describe({ kind: 'unknown' }, { title: 'Page Not Found', location: { pathname: '/en-US/p/x' } }), /no buy button on "Page Not Found" \/en-US\/p\/x/);
});

const checkout = (extra = {}) => ({
  doneText: false, launcherPrompt: false, ownedCount: 0, captcha: false, deviceContinue: null, confirmButtons: {}, dialogText: '', ...extra,
});
const BTN = {};

test('checkout: the EU consent first, then "Add to library", then "Place order", each once', () => {
  const snap = checkout({ confirmButtons: { 'place order': BTN, 'i accept': BTN } });
  assert.deepEqual(nextCheckoutStep(snap, {}), { type: 'click', label: 'i accept' });
  assert.deepEqual(nextCheckoutStep(snap, { clicked: new Set(['i accept']) }), { type: 'click', label: 'place order' });
  assert.deepEqual(nextCheckoutStep(snap, { clicked: new Set(['i accept', 'place order']) }), { type: 'wait' });
});

test('checkout: nothing is clicked while a captcha is up', () => {
  assert.deepEqual(nextCheckoutStep(checkout({ captcha: true, confirmButtons: { 'place order': BTN } })), { type: 'captcha' });
});

test('checkout: "Device not supported" is dismissed before confirming', () => {
  assert.deepEqual(nextCheckoutStep(checkout({ deviceContinue: BTN, confirmButtons: { 'place order': BTN } })), { type: 'dismissDevice' });
});

test('checkout: done by the confirmation, the launcher prompt, or one more "In Library"', () => {
  assert.equal(nextCheckoutStep(checkout({ doneText: true, captcha: true })).type, 'done');
  assert.equal(nextCheckoutStep(checkout({ launcherPrompt: true })).type, 'done');
  assert.deepEqual(nextCheckoutStep(checkout({ ownedCount: 2 }), { ownedBefore: 1 }), { type: 'done', how: 'In Library' });
  assert.equal(nextCheckoutStep(checkout({ ownedCount: 1 }), { ownedBefore: 1 }).type, 'wait');
});
