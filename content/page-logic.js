// What an Epic store page shows, read from its markup. A classic script (the
// content scripts share it through globalThis.EFG) with no chrome.* calls, so
// node --test can check the decisions too.
//
// When Epic changes its pages, the fix almost always belongs in the three
// tables right below. Labels are lowercase, matched against the trimmed text
// of the element; claim tabs load pages with ?lang=en-US, so they're English.
(function (root) {
  'use strict';

  const SEL = {
    // Epic's header web component; once hydrated it says isloggedin="true|false".
    nav: 'egs-navigation',
    // The product's buy buttons (hashed CSS-module class, or the older test id).
    buyButton: 'button[class*="_sidebarBuyButton_"], [data-testid="purchase-cta-button"]',
    // Full-screen gates over the page: date of birth, age check, region.
    contentGate: 'section[data-testid="content-gate"]',
    gateLoading: '[data-testid="content-gate-loading"]',
    // Cloudflare's "Just a moment..." page instead of the store.
    cfChallenge: '.cf_challenge_container, #challenge-form, #challenge-running',
    // A captcha frame. Pages always carry a hidden one: only a visible frame
    // of real size means a challenge is waiting.
    captchaFrame: 'iframe[src*="hcaptcha.com"], iframe[id^="talon_frame"], iframe[src*="talon-website"]',
    // Epic's dialog after a finished order ("Is Epic Games Launcher installed?").
    launcherPrompt: '#launcher-onboard-install-prompt-title, #launcher-onboard-rewards-intro-title, #launcher-onboard-install-retry-title',
    dialog: '[role="dialog"]',
  };

  const TEXT = {
    cfTitle: /^just a moment/i,
    regionGate: /unavailable in your (?:platform or )?region/i,
    orderDone: /thanks for your order|it['’]s all yours|has been added to your library/i,
    deviceNotSupported: /not\s+(?:supported|compatible)/i,
    // DLC whose base game the account doesn't own. Unverified wording: kept
    // broad, and only consulted when no known buy button answers.
    baseGame: /requires? (?:the )?base game|base game (?:is )?required|you (?:must|need to) own/i,
  };

  const LABELS = {
    get: 'get',
    owned: 'in library',
    loading: 'loading',
    // A price instead of "Get": not free for this account. Never clicked.
    paid: ['buy now', 'buy', 'add to cart', 'pre-purchase', 'pre-order', 'purchase'],
    // Checkout buttons, highest priority first. Each is clicked once at most:
    // a second click during Epic's transition cancels the order.
    confirm: ['i accept', 'add to library', 'place order'],
    deviceContinue: 'continue',
  };

  const MIN_CAPTCHA_PX = 50;

  function norm(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function clean(text, max = 120) {
    return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function innerText(doc) {
    try {
      return doc?.body?.innerText ?? '';
    } catch {
      return '';
    }
  }

  // true / false once the header says so; null until then (never "signed out").
  function readLogin(doc) {
    const value = doc.querySelector(SEL.nav)?.getAttribute('isloggedin');
    if (value == null) return null;
    return value === 'true';
  }

  function buyButtons(doc) {
    return Array.from(doc.querySelectorAll(SEL.buyButton));
  }

  function isEnabled(button) {
    return !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }

  function findGetButton(doc) {
    return buyButtons(doc).find((b) => norm(b.textContent) === LABELS.get && isEnabled(b)) ?? null;
  }

  function countOwned(doc) {
    return buyButtons(doc).filter((b) => norm(b.textContent) === LABELS.owned).length;
  }

  // Plain data about the page, for classifyPage.
  function snapshotPage(doc) {
    const gate = doc.querySelector(SEL.contentGate);
    const title = String(doc.title ?? '');
    const buyLabels = buyButtons(doc).map((b) => norm(b.textContent));
    const known = buyLabels.some((l) => l === LABELS.get || l === LABELS.owned || LABELS.paid.includes(l));
    return {
      loginAttr: doc.querySelector(SEL.nav)?.getAttribute('isloggedin') ?? null,
      securityCheck: TEXT.cfTitle.test(title.trim()) || doc.querySelector(SEL.cfChallenge) !== null,
      gateText: gate ? clean(`${gate.getAttribute('aria-label') ?? ''} ${gate.textContent ?? ''}`, 300) : null,
      gateLoading: doc.querySelector(SEL.gateLoading) !== null,
      buyLabels,
      baseGameNotice: known ? false : TEXT.baseGame.test(innerText(doc)),
      title: clean(title, 80),
    };
  }

  // One of: securityCheck, signedOut, regionGate, gate, loading, get, owned,
  // priced, needsBaseGame, otherButton, unknown.
  function classifyPage(s) {
    if (s.securityCheck) return { kind: 'securityCheck' };
    if (s.loginAttr === 'false') return { kind: 'signedOut' };
    if (s.gateText !== null && s.gateText !== undefined) {
      return TEXT.regionGate.test(s.gateText) ? { kind: 'regionGate' } : { kind: 'gate', text: clean(s.gateText, 80) };
    }
    if (s.gateLoading) return { kind: 'loading' };
    const labels = s.buyLabels ?? [];
    if (labels.includes(LABELS.get)) return { kind: 'get', loginKnown: s.loginAttr === 'true' };
    if (labels.includes(LABELS.owned)) return { kind: 'owned' };
    const paid = labels.find((l) => LABELS.paid.includes(l));
    if (paid) return { kind: 'priced', label: paid };
    if (labels.some((l) => /base game/.test(l)) || s.baseGameNotice) return { kind: 'needsBaseGame' };
    if (labels.length === 0) return { kind: 'unknown' };
    if (labels.every((l) => l === LABELS.loading || l === '')) return { kind: 'loading' };
    return { kind: 'otherButton', label: labels.find((l) => l) ?? '' };
  }

  // Whether waiting longer could still change what the claim does. "Get"
  // waits for the header to say who's signed in.
  function isSettled(state) {
    switch (state.kind) {
      case 'get': return state.loginKnown === true;
      case 'loading': case 'unknown': case 'otherButton': return false;
      default: return true;
    }
  }

  function describe(state, doc) {
    switch (state.kind) {
      case 'get': return '"Get" button';
      case 'owned': return '"In Library"';
      case 'signedOut': return 'signed out of the store';
      case 'regionGate': return 'not available in this region';
      case 'gate': return `Epic gate "${state.text}"`;
      case 'securityCheck': return 'Cloudflare security check';
      case 'loading': return 'page still loading';
      case 'priced': return `a price instead of "Get" ("${state.label}")`;
      case 'needsBaseGame': return 'needs the base game';
      case 'otherButton': return `buy button says "${state.label}"`;
      default: {
        const where = doc?.location ? doc.location.pathname : '';
        return `no buy button on "${clean(doc?.title, 60)}" ${where}`.trim();
      }
    }
  }

  // The page and its same-origin frames (Epic's checkout is one); others,
  // like a captcha's, can't be read and are skipped.
  function checkoutRoots(doc) {
    const roots = [doc];
    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      try {
        if (frame.contentDocument) roots.push(frame.contentDocument);
      } catch {
        // cross-origin
      }
    }
    return roots;
  }

  function isCaptchaShown(rootDoc) {
    return Array.from(rootDoc.querySelectorAll(SEL.captchaFrame)).some((frame) => {
      const rect = frame.getBoundingClientRect();
      if (rect.width < MIN_CAPTCHA_PX || rect.height < MIN_CAPTCHA_PX) return false;
      const view = frame.ownerDocument?.defaultView;
      const style = view ? view.getComputedStyle(frame) : null;
      return !style || (style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0');
    });
  }

  function findButton(rootDoc, label) {
    return Array.from(rootDoc.querySelectorAll('button')).find((b) => norm(b.textContent) === label && isEnabled(b)) ?? null;
  }

  function findDeviceContinue(roots) {
    for (const rootDoc of roots) {
      for (const dialog of Array.from(rootDoc.querySelectorAll(SEL.dialog))) {
        if (TEXT.deviceNotSupported.test(dialog.textContent ?? '')) {
          const button = findButton(dialog, LABELS.deviceContinue);
          if (button) return button;
        }
      }
    }
    return null;
  }

  // Plain data about the checkout, for nextCheckoutStep (plus the elements
  // it may click).
  function snapshotCheckout(doc) {
    const roots = checkoutRoots(doc);
    const allText = roots.map(innerText).join('\n');
    const dialogText = [
      ...Array.from(doc.querySelectorAll(SEL.dialog)).map((d) => d.innerText ?? d.textContent ?? ''),
      ...roots.slice(1).map(innerText),
    ].join(' ');
    const confirmButtons = {};
    for (const label of LABELS.confirm) {
      for (const rootDoc of roots) {
        const button = findButton(rootDoc, label);
        if (button) {
          confirmButtons[label] = button;
          break;
        }
      }
    }
    return {
      doneText: TEXT.orderDone.test(allText),
      launcherPrompt: roots.some((r) => r.querySelector(SEL.launcherPrompt) !== null),
      ownedCount: countOwned(doc),
      captcha: roots.some(isCaptchaShown),
      deviceContinue: findDeviceContinue(roots),
      confirmButtons,
      dialogText: clean(dialogText, 300),
    };
  }

  // What to do next in the checkout: done, captcha (wait for the user),
  // dismissDevice, click (a confirm label not clicked yet), or wait.
  function nextCheckoutStep(s, { ownedBefore = 0, clicked = new Set() } = {}) {
    if (s.doneText) return { type: 'done', how: 'confirmation' };
    if (s.launcherPrompt) return { type: 'done', how: 'launcher prompt' };
    if (s.ownedCount > ownedBefore) return { type: 'done', how: 'In Library' };
    if (s.captcha) return { type: 'captcha' };
    if (s.deviceContinue) return { type: 'dismissDevice' };
    for (const label of LABELS.confirm) {
      if (s.confirmButtons?.[label] && !clicked.has(label)) return { type: 'click', label };
    }
    return { type: 'wait' };
  }

  // The events a person's click sends, in order. (No `view`: the element may
  // sit in the checkout frame, another window than this script's.)
  function click(element) {
    if (!element) return;
    for (const type of ['mousedown', 'mouseup', 'click']) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
  }

  root.EFG = Object.freeze({
    SEL, TEXT, LABELS,
    norm, clean, readLogin, findGetButton, countOwned,
    snapshotPage, classifyPage, isSettled, describe,
    checkoutRoots, isCaptchaShown, snapshotCheckout, nextCheckoutStep, click,
  });
})(globalThis);
