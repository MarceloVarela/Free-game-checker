// Shared by the store content scripts (top frame only), through globalThis.FGG.
// - hello: tells the background whether you're signed in, and learns whether
//   this tab is one of its claim tabs (by tab id). Nothing is ever clicked or
//   sent in a tab the extension didn't open.
// - proxyFetch: when a store's list sits behind Cloudflare, the background asks
//   it from inside a tab of that store. Same-origin addresses only.
(() => {
  'use strict';
  if (window.top !== window || globalThis.FGG) return;

  const LOG = '[free-game-grabber]';
  const USER_WAIT_MS = 10 * 60_000;      // for you to pass a check
  const CLOUDFLARE_GRACE_MS = 20_000;    // Cloudflare's check passing by itself
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      console.warn(LOG, 'background unreachable:', error?.message ?? error);
      return null;
    }
  }

  function isCloudflare(doc = document) {
    return /^just a moment/i.test(doc.title ?? '')
      || Boolean(doc.querySelector('#challenge-form, #challenge-running, .cf_challenge_container, #cf-challenge-running'));
  }

  async function report(outcome, extra = {}) {
    console.log(LOG, 'outcome:', outcome, extra.detail ?? '');
    await send({ type: 'result', outcome, why: extra.why ?? null, detail: String(extra.detail ?? '').slice(0, 300) });
  }

  // Cloudflare's check: it usually passes by itself and reloads the page (the
  // new page carries on with the claim), so you're only asked after a while.
  // Resolves true once the page shows something else; false if it never did.
  async function waitOutCloudflare() {
    if (!isCloudflare()) return true;
    const quietUntil = Date.now() + CLOUDFLARE_GRACE_MS;
    while (Date.now() < quietUntil) {
      await sleep(1000);
      if (!isCloudflare()) return true;
    }
    await send({ type: 'needsUser', reason: 'securityCheck' });
    const deadline = Date.now() + USER_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(1000);
      if (!isCloudflare()) return true;
    }
    return false;
  }

  // A same-origin request with this site's cookies, as the page's own.
  async function fetchText(path, init = {}) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
    return { status: response.status, body: await response.text(), redirected: response.redirected, url: response.url };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'proxyFetch' || sender.id !== chrome.runtime.id) return false;
    let target;
    try {
      target = new URL(message.url, location.href);
    } catch {
      sendResponse({ status: 0, body: 'bad address' });
      return false;
    }
    if (target.origin !== location.origin) {
      sendResponse({ status: 0, body: 'not this site' });
      return false;
    }
    const init = message.init ?? {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    fetch(target.href, {
      method: init.method === 'POST' ? 'POST' : 'GET',
      headers: init.headers ?? {},
      body: init.method === 'POST' ? init.body : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => sendResponse({ status: response.status, body: await response.text() }))
      .catch((error) => sendResponse({ status: 0, body: String(error?.message ?? error) }))
      .finally(() => clearTimeout(timer));
    return true;
  });

  // The page's part: say hello, and claim if the background says this is a
  // claim tab. `readLogin` resolves true, false or null (unknown).
  async function start({ readLogin, claim }) {
    let login = null;
    try {
      login = await readLogin();
    } catch (error) {
      console.warn(LOG, 'sign-in check failed:', error);
    }
    const reply = await send({ type: 'hello', login, url: location.href, cloudflare: isCloudflare() });
    if (!reply?.claim || !claim) return;
    try {
      await claim(reply.job);
    } catch (error) {
      console.error(LOG, error);
      await report('failed', { detail: `script error: ${error?.message ?? error}` });
    }
  }

  globalThis.FGG = { LOG, USER_WAIT_MS, sleep, send, report, isCloudflare, waitOutCloudflare, fetchText, start };
})();
