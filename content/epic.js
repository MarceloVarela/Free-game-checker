// Runs on every store.epicgames.com page (top frame only).
// - Every page: tells the background whether you're signed in to Epic.
// - A claim tab the background opened: claims that game. Nothing is ever
//   clicked in a tab the extension didn't open (the background decides, by tab).
(() => {
  'use strict';
  if (window.top !== window || globalThis.__epicClaimerLoaded) return;
  globalThis.__epicClaimerLoaded = true;

  const EFG = globalThis.EFG;
  const LOG = '[free-game-grabber]';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

  const LOGIN_WAIT_MS = 10_000;     // for the header to say who's signed in
  const PAGE_WAIT_MS = 15_000;      // for the buy button
  const LOADING_WAIT_MS = 45_000;   // while it says "Loading"
  const USER_WAIT_MS = 10 * 60_000; // for you to pass a captcha, gate or check
  const CLOUDFLARE_GRACE_MS = 20_000; // Cloudflare's check passing by itself
  const CHECKOUT_MS = 60_000;       // after "Get"
  const AFTER_CLICK_MS = 30_000;    // more time after each checkout click

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      console.warn(LOG, 'background unreachable:', error?.message ?? error);
      return null;
    }
  }

  async function detectLogin() {
    const deadline = Date.now() + LOGIN_WAIT_MS;
    for (;;) {
      const value = EFG.readLogin(document);
      if (value !== null || Date.now() >= deadline) return value;
      await sleep(250);
    }
  }

  function readPage() {
    return EFG.classifyPage(EFG.snapshotPage(document));
  }

  // The page once it shows something to act on, the same twice in a row (a
  // button can change while the account's library loads), or whatever it
  // shows when the time is up.
  async function waitForPage() {
    const start = Date.now();
    let previous = null;
    for (;;) {
      const state = readPage();
      if (EFG.isSettled(state) && previous?.kind === state.kind) return state;
      const limit = state.kind === 'loading' ? LOADING_WAIT_MS : PAGE_WAIT_MS;
      if (Date.now() - start >= limit) return state;
      previous = state;
      await sleep(500);
    }
  }

  // A gate or Cloudflare's check: only you can pass it. The background brings
  // the tab forward; this waits until the page shows something else.
  async function waitForUser(state) {
    if (state.kind === 'securityCheck') {
      // Cloudflare's check usually passes by itself in a few seconds (the page
      // then reloads, and the new page carries on): you're only asked after this.
      const quietUntil = Date.now() + CLOUDFLARE_GRACE_MS;
      while (Date.now() < quietUntil) {
        await sleep(1000);
        const now = readPage();
        if (now.kind !== 'securityCheck' && now.kind !== 'loading') return waitForPage();
      }
    }
    await send({ type: 'needsUser', reason: state.kind, detail: state.text ?? '' });
    const deadline = Date.now() + USER_WAIT_MS;
    let current = state;
    while (Date.now() < deadline) {
      await sleep(1000);
      current = readPage();
      if (!['gate', 'securityCheck', 'loading'].includes(current.kind)) return waitForPage();
    }
    return current;
  }

  async function report(outcome, extra = {}) {
    console.log(LOG, 'outcome:', outcome, extra.detail ?? '');
    await send({ type: 'result', outcome, why: extra.why ?? null, detail: String(extra.detail ?? '').slice(0, 300) });
  }

  async function claim(job) {
    console.log(LOG, 'claim tab for', job.title);
    let state = await waitForPage();
    for (let round = 0; round < 3; round++) {
      if (state.kind === 'gate' || state.kind === 'securityCheck') {
        state = await waitForUser(state);
        if (state.kind === 'gate' || state.kind === 'securityCheck') {
          return report('userTimeout', { detail: EFG.describe(state, document) });
        }
      }
      switch (state.kind) {
        case 'signedOut': return report('signedOut');
        case 'owned': return report('owned');
        case 'regionGate': return report('notFreeHere', { why: 'region', detail: 'not available in your region' });
        case 'priced': return report('notFreeHere', { why: 'price', detail: state.label });
        case 'needsBaseGame': return report('needsBaseGame', { detail: 'the page says the base game is needed' });
        case 'get': break;
        default: return report('failed', { detail: EFG.describe(state, document) });
      }
      // Not at once, as a person wouldn't; and read again right before the
      // click, since a gate can render after "Get" did.
      await sleep(rand(300, 900));
      const latest = readPage();
      const button = latest.kind === 'get' ? EFG.findGetButton(document) : null;
      if (!button) {
        state = latest;
        continue;
      }
      const ownedBefore = EFG.countOwned(document);
      EFG.click(button);
      void send({ type: 'checkoutStarted', loginKnown: latest.loginKnown === true });
      console.log(LOG, 'clicked "Get"');
      const end = await checkout(ownedBefore);
      return report(end.outcome, end);
    }
    return report('failed', { detail: `the page kept changing (${EFG.describe(state, document)})` });
  }

  // Drives Epic's checkout after "Get" until it says the order is done.
  async function checkout(ownedBefore) {
    const clicked = new Set();
    const steps = ['Get'];
    let deadline = Date.now() + CHECKOUT_MS;
    let captchaUp = false;
    let announced = false;
    while (Date.now() < deadline) {
      const snap = EFG.snapshotCheckout(document);
      if (captchaUp && !snap.captcha) {
        // Solved. Epic may move on by itself or want the interrupted step
        // again, so the labels may be clicked once more after a moment.
        captchaUp = false;
        steps.push('captcha solved');
        clicked.clear();
        await sleep(3000);
        continue;
      }
      const step = EFG.nextCheckoutStep(snap, { ownedBefore, clicked });
      if (step.type === 'done') return { outcome: 'claimed', detail: `${steps.join(' > ')} > done (${step.how})` };
      if (step.type === 'captcha') {
        if (!captchaUp) {
          captchaUp = true;
          steps.push('captcha');
          deadline = Math.max(deadline, Date.now() + USER_WAIT_MS);
          if (!announced) {
            announced = true;
            await send({ type: 'needsUser', reason: 'captcha' });
          }
        }
        await sleep(1000);
        continue;
      }
      if (step.type === 'dismissDevice') {
        steps.push('Device not supported > Continue');
        await sleep(rand(200, 400));
        EFG.click(snap.deviceContinue);
        await sleep(rand(400, 700));
        continue;
      }
      if (step.type === 'click') {
        clicked.add(step.label);
        steps.push(step.label);
        await sleep(rand(200, 400));
        EFG.click(snap.confirmButtons[step.label]);
        deadline = Math.max(deadline, Date.now() + AFTER_CLICK_MS);
        await sleep(rand(800, 1200));
        continue;
      }
      await sleep(250);
    }
    const last = EFG.snapshotCheckout(document);
    if (last.captcha) return { outcome: 'userTimeout', detail: 'the captcha was not solved' };
    if (EFG.TEXT.baseGame.test(last.dialogText)) return { outcome: 'needsBaseGame', detail: last.dialogText };
    return { outcome: 'stalled', detail: `${steps.join(' > ')}; showing: ${last.dialogText || 'nothing readable'}` };
  }

  async function main() {
    const login = await detectLogin();
    const reply = await send({ type: 'hello', login, url: location.href, cloudflare: Boolean(globalThis.FGG?.isCloudflare?.()) });
    if (!reply?.claim) return;
    try {
      await claim(reply.job);
    } catch (error) {
      console.error(LOG, error);
      await report('failed', { detail: `script error: ${error?.message ?? error}` });
    }
  }

  void main();
})();
