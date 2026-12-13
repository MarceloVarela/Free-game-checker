// Runs on every store.steampowered.com page (top frame only).
// - Every page: tells the background whether you're signed in to Steam.
// - A claim tab the background opened on a game's page: adds the free-to-keep
//   package to your account, the way Steam's own "Add to Account" does.
//
// "Add to Account" is a javascript: link (addToCart) a content script can't
// run, so this sends the very form that link submits, from this page with its
// cookies, then checks Steam's own library list for the game.
(() => {
  'use strict';
  if (window.top !== window || globalThis.__fggSteam) return;
  globalThis.__fggSteam = true;
  const { FGG, FGL } = globalThis;

  async function readLogin() {
    for (let i = 0; i < 20; i++) {
      const value = FGL.readSteamLogin(document);
      if (value !== null) return value;
      await FGG.sleep(250);
    }
    return null;
  }

  async function owns(appId, subId) {
    try {
      const answer = await FGG.fetchText(`/dynamicstore/userdata/?t=${Date.now()}`);
      return answer.status === 200 ? FGL.steamOwns(answer.body, appId, subId) : null;
    } catch {
      return null;
    }
  }

  async function claim(job) {
    const appId = job.appId ?? Number(location.pathname.match(/\/app\/(\d+)/)?.[1]);
    const page = FGL.snapshotSteam(document, location.pathname);
    const decision = FGL.decideSteam(page);
    if (decision.kind === 'ageCheck') {
      // Steam's answer loads the game's page, whose script carries on.
      await FGG.send({ type: 'needsUser', reason: 'ageCheck' });
      const deadline = Date.now() + FGG.USER_WAIT_MS;
      while (Date.now() < deadline) {
        await FGG.sleep(2000);
        if (!/^\/agecheck\//.test(location.pathname)) return;
      }
      return FGG.report('userTimeout', { detail: "Steam's age check wasn't answered" });
    }
    if (FGL.readSteamLogin(document) === false) return FGG.report('signedOut');
    switch (decision.kind) {
      case 'owned': return FGG.report('owned');
      case 'notApp': return FGG.report('failed', { detail: 'Steam showed another page instead of the game (not sold in your region?)' });
      case 'priced': return FGG.report('notFreeHere', { why: 'price', detail: decision.label });
      case 'none': return FGG.report('failed', { detail: 'no "Add to Account" on the page (the promotion may have ended)' });
      default:
    }
    const form = document.querySelector(`form[name="add_to_cart_${decision.subId}"]`);
    const action = form?.getAttribute('action') ?? '';
    if (!form || !FGL.isFreeLicenseAction(action)) return FGG.report('failed', { detail: "Steam's free-license form changed" });

    await FGG.sleep(400 + Math.floor(Math.random() * 600));
    const body = new URLSearchParams();
    for (const [name, value] of new FormData(form)) {
      if (typeof value === 'string') body.append(name, value);
    }
    let response;
    try {
      response = await fetch(new URL(action, location.href).href, { method: 'POST', body, credentials: 'same-origin' });
    } catch (error) {
      return FGG.report('failed', { detail: `Steam didn't answer "Add to Account" (${error?.message ?? error})` });
    }
    if (response.redirected && /^\/login/.test(new URL(response.url).pathname)) return FGG.report('signedOut');
    if (!response.ok) return FGG.report('failed', { detail: `Steam answered "Add to Account" with HTTP ${response.status}` });

    for (let i = 0; i < 4; i++) {
      await FGG.sleep(1500 + i * 1000);
      if (await owns(appId, decision.subId)) return FGG.report('claimed', { detail: 'Add to Account > in your library' });
    }
    if (page.dlc) return FGG.report('needsBaseGame', { detail: "Steam took the request, but the DLC isn't on the account (its base game may be needed)" });
    return FGG.report('failed', { detail: "Steam took the request, but the game didn't show up in your library" });
  }

  void FGG.start({ readLogin, claim });
})();
