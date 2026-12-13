// Runs on freebies.indiegala.com and www.indiegala.com pages (top frame only).
// - Every page: tells the background whether you're signed in to IndieGala.
// - A claim tab the background opened on a freebie's page: adds it to your
//   IndieGala library through the address the page's own button uses, with
//   the page's CSRF token, from this page so your session goes along.
(() => {
  'use strict';
  if (window.top !== window || globalThis.__fggIndieGala) return;
  globalThis.__fggIndieGala = true;
  const { FGG, FGL } = globalThis;

  async function readLogin() {
    for (let i = 0; i < 20; i++) {
      const value = FGL.readIndieGalaLogin(document);
      if (value !== null) return value;
      await FGG.sleep(250);
    }
    return null;
  }

  async function claim(job) {
    if (!(await FGG.waitOutCloudflare())) return FGG.report('userTimeout', { detail: "IndieGala's security check wasn't passed" });
    if (location.hostname !== 'freebies.indiegala.com') return FGG.report('failed', { detail: "IndieGala didn't show the freebie's page" });
    const login = await readLogin();
    if (login === false) return FGG.report('signedOut');
    const slug = location.pathname.replace(/^\/+|\/+$/g, '');
    const token = document.querySelector('input[name="csrfmiddlewaretoken"]')?.getAttribute('value') ?? '';
    const productId = FGL.indieGalaProductId(document.documentElement.outerHTML, job.productId);
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(slug) || !token || !productId) {
      return FGG.report('failed', { detail: "the freebie's page changed (no product id or token found)" });
    }
    await FGG.sleep(400 + Math.floor(Math.random() * 600));
    let answer;
    try {
      answer = await FGG.fetchText(`/developers/ajax/add-to-library/${productId}/${slug}/freebies`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': token,
          'X-CSRF-Token': token,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
    } catch (error) {
      return FGG.report('failed', { detail: `IndieGala didn't answer (${error?.message ?? error})` });
    }
    const result = FGL.indieGalaClaimAnswer(answer.status, answer.body);
    return FGG.report(result.outcome, { ...result, detail: result.detail ?? (result.outcome === 'claimed' ? 'added to your IndieGala library' : '') });
  }

  void FGG.start({ readLogin, claim });
})();
