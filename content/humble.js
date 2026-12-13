// Runs on www.humblebundle.com pages (top frame only). It clicks nothing:
// Humble's free games are yours to claim. It only says hello, so a tab the
// background opened to read Humble's store search (when Cloudflare refuses
// the direct request) is known to be ready; the request itself is
// content/common.js's proxyFetch.
(() => {
  'use strict';
  if (window.top !== window || globalThis.__fggHumble) return;
  globalThis.__fggHumble = true;
  void globalThis.FGG.start({ readLogin: async () => null, claim: null });
})();
