// Runs on every www.gog.com page (top frame only).
// - Every page: asks GOG's giveaway status, whose 401 is the one reliable
//   "signed out" (GOG's header can't be read reliably), and tells the background.
// - A claim tab the background opened: claims the running giveaway through
//   GOG's own claim address, from this page so your session goes along.
(() => {
  'use strict';
  if (window.top !== window || globalThis.__fggGog) return;
  globalThis.__fggGog = true;
  const { FGG, FGL } = globalThis;

  async function status() {
    try {
      const answer = await FGG.fetchText('/giveaway/status', { headers: { Accept: 'application/json' } });
      return FGL.gogStatus(answer.status, answer.body);
    } catch {
      return { login: null, claimed: null, running: null };
    }
  }

  async function claim() {
    if (!(await FGG.waitOutCloudflare())) return FGG.report('userTimeout', { detail: "GOG's security check wasn't passed" });
    const before = await status();
    if (before.login === false) return FGG.report('signedOut');
    if (before.claimed === true) return FGG.report('owned');
    if (before.running === false) return FGG.report('failed', { detail: 'GOG has no giveaway running any more' });

    await FGG.sleep(400 + Math.floor(Math.random() * 600));
    let answer;
    try {
      answer = await FGG.fetchText('/giveaway/claim', { headers: { Accept: 'application/json' } });
    } catch (error) {
      return FGG.report('failed', { detail: `GOG didn't answer the claim (${error?.message ?? error})` });
    }
    const result = FGL.gogClaimAnswer(answer.status, answer.body);
    if (result.outcome === 'claimed') {
      const after = await status();
      return FGG.report('claimed', { detail: after.claimed === true ? 'claimed > GOG confirms it' : 'claimed' });
    }
    return FGG.report(result.outcome, result);
  }

  void FGG.start({ readLogin: async () => (await status()).login, claim });
})();
