// Background: does the cross-origin work the content script can't do
// (fetching Amazon pages, hashing product images, driving the helper tabs).

const ALLOWED_HOSTS = [
  /^www\.amazon\.(nl|de|com\.be|fr|it|es)$/,
  /^www\.google\.com$/,
  /^www\.bol\.com$/,
  /^media\.s-bol\.com$/,
  /^image\.snappy\.com$/,
  /^m\.media-amazon\.com$/,
  /^images-(eu|na)\.ssl-images-amazon\.com$/,
];

function assertAllowed(url) {
  if (/^data:image\/(jpeg|png|webp|gif);base64,/.test(url)) return; // inline images from Google results
  const u = new URL(url);
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.some((re) => re.test(u.hostname))) {
    throw new Error('Host not allowed: ' + u.hostname);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'fetchText') {
    fetchText(msg.url).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === 'helperFetch') {
    helperFetch(msg.site, msg.url).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === 'helperShow') {
    showHelperTab(msg.site).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === 'helperDone') {
    closeHelperTab(msg.site);
    return false;
  }
  if (msg?.type === 'imageHash') {
    imageHash(msg.url).then(
      (hash) => sendResponse({ ok: true, hash }),
      (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
    );
    return true;
  }
  return false;
});

async function fetchText(url) {
  assertAllowed(url);
  const r = await fetch(url, {
    credentials: 'include',
    headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-GB,en;q=0.9,nl;q=0.8' },
  });
  return { ok: r.ok, status: r.status, url: r.url, text: await r.text() };
}

// Difference hash (dHash, 64 bits) of the product, after trimming the white
// background so differently-framed shots of the same product still line up.
async function imageHash(url) {
  assertAllowed(url);
  const r = await fetch(url);
  if (!r.ok) throw new Error('image ' + r.status);
  const bmp = await createImageBitmap(await r.blob());

  // 1) Draw contained into 128x128 on white and find the non-white bbox.
  const S = 128;
  const c1 = new OffscreenCanvas(S, S);
  const x1 = c1.getContext('2d', { willReadFrequently: true });
  x1.fillStyle = '#fff';
  x1.fillRect(0, 0, S, S);
  const sc = Math.min(S / bmp.width, S / bmp.height);
  const dw = bmp.width * sc, dh = bmp.height * sc, ox = (S - dw) / 2, oy = (S - dh) / 2;
  x1.drawImage(bmp, ox, oy, dw, dh);
  const d1 = x1.getImageData(0, 0, S, S).data;
  let minX = S, minY = S, maxX = -1, maxY = -1;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      if (d1[i] < 235 || d1[i + 1] < 235 || d1[i + 2] < 235) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) { minX = 0; minY = 0; maxX = S - 1; maxY = S - 1; }

  // 2) Re-draw the cropped region (from the full-res bitmap) into a 72x64 square-ish canvas.
  const sx = (minX - ox) / sc, sy = (minY - oy) / sc;
  const sw = (maxX - minX + 1) / sc, sh = (maxY - minY + 1) / sc;
  const W = 72, H = 64;
  const c2 = new OffscreenCanvas(W, H);
  const x2 = c2.getContext('2d', { willReadFrequently: true });
  x2.fillStyle = '#fff';
  x2.fillRect(0, 0, W, H);
  x2.imageSmoothingQuality = 'high';
  const sc2 = Math.min(W / sw, H / sh);
  const w2 = sw * sc2, h2 = sh * sc2;
  x2.drawImage(bmp, sx, sy, sw, sh, (W - w2) / 2, (H - h2) / 2, w2, h2);
  const d2 = x2.getImageData(0, 0, W, H).data;

  // 3) Box-average down to 9x8 grayscale, then compare horizontal neighbours.
  const g = new Float32Array(9 * 8);
  const bw = W / 9, bh = H / 8;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      g[Math.floor(y / bh) * 9 + Math.floor(x / bw)] += 0.299 * d2[i] + 0.587 * d2[i + 1] + 0.114 * d2[i + 2];
    }
  }
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += g[y * 9 + x] > g[y * 9 + x + 1] ? '1' : '0';
  bmp.close?.();
  return bits;
}

// ---- helper tabs ----
// Google and bol.com answer plain background fetches with a "JavaScript required" /
// bot-check page, so we keep one inactive tab per site and run the searches from
// inside it (helper.js).
const HELPERS = {
  google: { host: 'www.google.com', home: 'https://www.google.com/search?q=gift+price+check&hl=en&gl=nl' },
  bol: { host: 'www.bol.com', home: 'https://www.bol.com/nl/nl/' },
};
const helperPromises = {};
const tabKey = (site) => 'helperTab:' + site;

// Helper tab ids live in storage.local so an extension update/reload can close the
// tabs the previous version opened. After a browser restart the ids mean nothing.
chrome.runtime.onInstalled.addListener(async () => {
  for (const site of Object.keys(HELPERS)) await closeHelperTab(site);
});
chrome.runtime.onStartup.addListener(() => chrome.storage.local.remove(Object.keys(HELPERS).map(tabKey)));

function helperFor(site) {
  const h = HELPERS[site];
  if (!h) throw new Error('unknown helper site ' + site);
  return h;
}

async function pingTab(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'helperPing' });
    return !!r?.ok;
  } catch {
    return false;
  }
}

async function getHelperTab(site) {
  const h = helperFor(site);
  const { [tabKey(site)]: tabId } = await chrome.storage.local.get(tabKey(site));
  if (tabId != null && (await pingTab(tabId))) return tabId;
  if (!helperPromises[site]) {
    helperPromises[site] = (async () => {
      const tab = await chrome.tabs.create({ url: h.home, active: false });
      await chrome.storage.local.set({ [tabKey(site)]: tab.id });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await pingTab(tab.id)) return tab.id;
      }
      throw new Error(`${h.host} helper tab did not load`);
    })().finally(() => (helperPromises[site] = null));
  }
  return helperPromises[site];
}

async function helperFetch(site, url) {
  assertAllowed(url);
  if (new URL(url).hostname !== helperFor(site).host) throw new Error('wrong host for ' + site);
  const tabId = await getHelperTab(site);
  const r = await chrome.tabs.sendMessage(tabId, { type: 'helperFetch', url });
  return r || { ok: false, error: `no response from ${site} tab` };
}

async function closeHelperTab(site) {
  const { [tabKey(site)]: tabId } = await chrome.storage.local.get(tabKey(site));
  if (tabId == null) return;
  await chrome.storage.local.remove(tabKey(site));
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  // Only close it if it is still on the helper's site (ids can be reused).
  if (tab && (!tab.url || new URL(tab.url).host === HELPERS[site].host)) await chrome.tabs.remove(tabId).catch(() => {});
}

// Bring a helper tab to the front (e.g. to solve a captcha); open it if it's gone.
async function showHelperTab(site) {
  const h = helperFor(site);
  const { [tabKey(site)]: tabId } = await chrome.storage.local.get(tabKey(site));
  let tab = null;
  if (tabId != null) tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    tab = await chrome.tabs.create({ url: h.home, active: true });
    await chrome.storage.local.set({ [tabKey(site)]: tab.id });
  }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}
