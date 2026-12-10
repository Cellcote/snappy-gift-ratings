// Runs in the extension's helper tabs (google.com, bol.com). These sites only serve
// real results to sessions that run their JavaScript / bot checks, so searches are
// fetched from inside a real page of that site (same origin, the site's own cookies).
const ALLOWED_PATHS = {
  'www.google.com': /^\/search$/,
  'www.bol.com': /^\/nl\/nl\/s\/$/,
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'helperPing') {
    // Only "ready" once the page has loaded and is not the site's bot-check interstitial.
    const ready = document.readyState !== 'loading' && !/powered and protected by/i.test(document.body?.innerText || '');
    sendResponse({ ok: ready, host: location.host });
    return false;
  }
  if (msg?.type !== 'helperFetch') return false;
  const u = new URL(msg.url, location.origin);
  const allowed = ALLOWED_PATHS[location.host];
  if (u.origin !== location.origin || !allowed || !allowed.test(u.pathname)) {
    sendResponse({ ok: false, error: `not allowed from ${location.host}: ${u.href}` });
    return false;
  }
  // Firefox: content.fetch runs as the page (first-party cookies); Chrome: plain fetch already does.
  const pageFetch = typeof content !== 'undefined' && content?.fetch ? content.fetch.bind(content) : fetch;
  pageFetch(u.href, { credentials: 'include' })
    .then(async (r) => sendResponse({ ok: r.ok, status: r.status, url: r.url, text: await r.text() }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
