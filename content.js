// Content script for gift.snappy.com: finds product cards, looks each one up on
// several Amazon stores, bol.com and Google sponsored products (via the service worker),
// shows rating + cheapest sure price, sorts and filters.
(() => {
  'use strict';
  const L = window.SGR;

  const STORES = ['amazon.nl', 'amazon.de', 'amazon.fr', 'amazon.com.be', 'amazon.it', 'amazon.es'];
  const DEFAULTS = {
    stores: ['amazon.nl', 'amazon.de', 'amazon.fr', 'amazon.com.be'],
    google: true,
    bol: true,
    ttlDays: 7,
    sort: 'default',
    minRating: 0,
    minPrice: '',
    maxPrice: '',
    hideUnmatched: false,
    newMode: 'visit', // off | visit | <days>
    onlyNew: false,
    autoRun: true,
    collapsed: false,
  };
  const SETTINGS_KEY = 'sgr:settings2';
  const CACHE_PREFIX = 'sgr:v2:'; // sgr:v2:<source>:<itemKey>
  const PIN_PREFIX = 'sgr:pin:';
  const LIST_PREFIX = 'sgr:list:'; // per gift list: visits + first-seen time of every gift
  const VISIT_GAP = 30 * 60e3; // reloads closer together than this are the same visit
  const OLD_PREFIXES = ['sgr:c:'];
  const SURE = 0.6;
  const MIN_SCORE = 0.35;
  const DELAYS = { google: [4000, 8000], amazon: [1200, 2200], bol: [1500, 3000] }; // per source lane, between requests

  let settings = { ...DEFAULTS };
  let ready = false;
  let paused = false;
  const items = [];
  const wrapItem = new WeakMap();
  const lanes = new Map(); // source -> {queue, busy, blocked}
  let panel = null;
  const listId = location.pathname.match(/\/choose\/([^/?#]+)/)?.[1] || location.pathname;
  let list = null; // {firstVisit, lastVisit, prevVisit, seen: {itemKey: ts}}

  // ---------- utils ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (msg) =>
    new Promise((res) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => res(r || { ok: false, error: chrome.runtime.lastError?.message || 'no response' }));
      } catch (e) {
        res({ ok: false, error: String(e.message || e) }); // extension reloaded
      }
    });
  const store = {
    get: (k) => chrome.storage.local.get(k).then((o) => o[k]),
    set: (k, v) => chrome.storage.local.set({ [k]: v }),
    del: (k) => chrome.storage.local.remove(k),
  };

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  }

  const fmtPrice = (v, cur) => {
    if (v == null) return null;
    try {
      return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: cur || 'EUR' }).format(v);
    } catch {
      return v.toFixed(2);
    }
  };
  const fmtCount = (n) => (n == null ? '' : n.toLocaleString('nl-NL'));
  const normKey = (brand, title) => L.tokens(`${brand} ${title}`).join('-').slice(0, 160);
  const storeLabel = (d) => 'Amazon.' + d.replace(/^amazon\./, '');
  const isAmazon = (src) => src.startsWith('amazon.');
  // Sources fetched through a helper tab of that site (they block background fetches).
  const helperSite = (src) => ({ google: 'google', 'bol.com': 'bol' })[src] || null;
  const enabledSources = () => [...settings.stores.filter((s) => STORES.includes(s)), ...(settings.bol ? ['bol.com'] : []), ...(settings.google ? ['google'] : [])];
  const cacheKey = (src, it) => `${CACHE_PREFIX}${src}:${it.key}`;
  const isFresh = (c) => c && Date.now() - c.ts < settings.ttlDays * 86400e3;
  const jitter = ([a, b]) => a + Math.random() * (b - a);
  const fmtDate = (ts) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

  // ---------- "new" tracking ----------
  let listTimer = null;
  const saveList = () => {
    clearTimeout(listTimer);
    listTimer = setTimeout(() => store.set(LIST_PREFIX + listId, list), 500);
  };
  // Gifts first seen after this moment can be "new"; the ones from the very first
  // visit to a list are the starting point.
  function newSince() {
    if (!list || settings.newMode === 'off') return null;
    const base = list.firstVisit + VISIT_GAP;
    const since = settings.newMode === 'visit' ? list.prevVisit : Date.now() - Number(settings.newMode) * 86400e3;
    return since == null ? null : Math.max(base, since);
  }
  const isNew = (it, since = newSince()) => since != null && it.firstSeen > since;

  function stars(rating) {
    const pct = Math.max(0, Math.min(100, (rating / 5) * 100));
    return h('span', { class: 'sgr-stars', title: `${rating} / 5` }, h('span', { class: 'sgr-stars-fill', style: `width:${pct}%` }));
  }

  // ---------- fetching & scoring ----------
  class BlockError extends Error {}

  async function getHtml(url, src) {
    const site = helperSite(src);
    const r = await send(site ? { type: 'helperFetch', site, url } : { type: 'fetchText', url });
    if (!r.ok && !r.text) throw new Error(r.error || `HTTP ${r.status}`);
    const blocked =
      src === 'google' ? L.isGoogleBlock(r.text, r.url) : src === 'bol.com' ? L.isBolBlock(r.text, r.status) : L.isCaptcha(r.text) || r.status === 503;
    if (blocked) {
      throw new BlockError(`${src} captcha`);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text;
  }

  const hashCache = new Map();
  function hashOf(url) {
    if (!url) return Promise.resolve(null);
    if (!hashCache.has(url)) hashCache.set(url, send({ type: 'imageHash', url }).then((r) => (r.ok ? r.hash : null)));
    return hashCache.get(url);
  }

  async function scoreOffers(it, offers, nImg) {
    for (const o of offers) o.text = L.textSim(it.title, it.brand, o.title);
    offers.sort((a, b) => b.text - a.text);
    const myHash = await hashOf(it.img);
    if (myHash) {
      await Promise.all(
        offers.slice(0, nImg).map(async (o) => {
          o.imgSim = L.hashSim(myHash, await hashOf(o.img));
        }),
      );
    }
    const weights = L.tokenWeights(it.title, offers.map((o) => o.title));
    for (const o of offers) rescore(it, o, weights);
    return offers.sort((a, b) => b.score - a.score);
  }

  // Score from raw signals (title + stored imgSim), so tuning never needs a re-fetch.
  function rescore(it, o, weights) {
    it.model ??= L.modelInfo(it.title);
    it.hasBrand ??= !!L.brandToken(it.brand);
    o.text = L.textSim(it.title, it.brand, o.title, weights);
    let sc = L.combinedScore(o.text, o.imgSim ?? null);
    const m = L.modelAdjust(it.model, o.title);
    o.modelHit = m.hit;
    if (m.hit) sc = Math.min(1, sc + 0.15);
    if (m.conflict) sc *= 0.5;
    o.accessory = L.isAccessory(it.title, it.brand, o.title);
    if (o.accessory) sc *= 0.6;
    // No brand (Snappy's own baskets/boxes): only trust it if the photo agrees.
    if (!it.hasBrand && !(o.imgSim >= 0.85)) sc = Math.min(sc, SURE - 0.01);
    o.score = Math.round(sc * 1000) / 1000;
    return o;
  }

  async function searchAmazon(it, domain) {
    const queries = L.buildQueries(it.brand, it.title);
    let results = [];
    for (const query of queries) {
      const html = await getHtml(`https://www.${domain}/s?k=${encodeURIComponent(query)}&language=en_GB`, domain);
      results = L.parseSearch(html, domain);
      if (results.length && Math.max(...results.map((r) => L.textSim(it.title, it.brand, r.title))) >= 0.5) break;
      await sleep(500);
    }
    for (const r of results) {
      r.source = domain;
      r.shop = storeLabel(domain);
    }
    return (await scoreOffers(it, results, 12)).slice(0, 6);
  }

  async function searchGoogle(it) {
    const query = L.buildQueries(it.brand, it.title)[0];
    const html = await getHtml(`https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=nl`, 'google');
    return (await scoreOffers(it, L.parseGoogle(html), 40)).slice(0, 12);
  }

  async function searchBol(it) {
    const queries = L.buildQueries(it.brand, it.title);
    let results = [];
    for (const query of queries) {
      results = L.parseBol(await getHtml(`https://www.bol.com/nl/nl/s/?searchtext=${encodeURIComponent(query)}`, 'bol.com'));
      if (results.length && Math.max(...results.map((r) => L.textSim(it.title, it.brand, r.title))) >= 0.5) break;
      await sleep(500);
    }
    return (await scoreOffers(it, results, 12)).slice(0, 6);
  }

  async function fetchAmazonProduct(domain, asin) {
    const html = await getHtml(`https://www.${domain}/dp/${asin}?language=en_GB`, domain);
    const p = L.parseProduct(html, domain, asin);
    if (!p) throw new Error('Could not read Amazon product page');
    return { ...p, source: domain, shop: storeLabel(domain), score: 1 };
  }

  // Keep the cache small: inline (data:) images from Google are only needed for hashing.
  const forStorage = (o) => ({ ...o, img: o.img && o.img.startsWith('data:') ? null : o.img });

  // ---------- lanes (one queue per source, so stores run in parallel) ----------
  function lane(src) {
    if (!lanes.has(src)) lanes.set(src, { queue: [], busy: false, blocked: false });
    return lanes.get(src);
  }

  function enqueue(it, src, opts = {}) {
    const ln = lane(src);
    const existing = ln.queue.find((t) => t.it === it);
    if (existing) Object.assign(existing, opts);
    else ln.queue.push({ it, ...opts });
    it.pending.add(src);
    renderBadge(it);
    pumpLane(src);
  }

  async function pumpLane(src) {
    const ln = lane(src);
    updatePanel();
    if (helperSite(src) && !ln.busy && !ln.blocked && !ln.queue.length && ln.used) {
      ln.used = false;
      send({ type: 'helperDone', site: helperSite(src) }); // close the helper tab
    }
    if (ln.busy || ln.blocked || paused || !ln.queue.length) return;
    if (helperSite(src)) ln.used = true;
    const task = ln.queue.shift();
    const it = task.it;
    ln.busy = true;
    try {
      if (task.pinRefresh && it.pin?.offer?.asin) {
        it.pin = { offer: await fetchAmazonProduct(src, it.pin.offer.asin), ts: Date.now() };
        await store.set(PIN_PREFIX + it.key, it.pin);
      } else {
        const offers = src === 'google' ? await searchGoogle(it) : src === 'bol.com' ? await searchBol(it) : await searchAmazon(it, src);
        const entry = { ts: Date.now(), offers: offers.map(forStorage) };
        await store.set(cacheKey(src, it), entry);
        it.src[src] = entry;
      }
      delete it.errors[src];
      it.pending.delete(src);
    } catch (e) {
      if (e instanceof BlockError) {
        ln.blocked = true;
        ln.queue.unshift(task);
      } else {
        it.errors[src] = e.message;
        it.pending.delete(src);
      }
    }
    recompute(it);
    await sleep(jitter(isAmazon(src) ? DELAYS.amazon : src === 'bol.com' ? DELAYS.bol : DELAYS.google));
    ln.busy = false;
    pumpLane(src);
  }

  function pumpAll() {
    for (const src of lanes.keys()) pumpLane(src);
    updatePanel();
  }

  // Load cache for every enabled source, queue the missing/stale ones.
  async function primeItem(it, force = false) {
    const pin = await store.get(PIN_PREFIX + it.key);
    it.pin = pin || null;
    for (const src of enabledSources()) {
      const cached = await store.get(cacheKey(src, it));
      if (cached) it.src[src] = cached;
      if ((force || !isFresh(cached)) && (settings.autoRun || force) && !it.pending.has(src)) enqueue(it, src);
    }
    recompute(it);
  }

  function recompute(it) {
    const en = new Set(enabledSources());
    const offers = Object.entries(it.src)
      .filter(([src]) => en.has(src))
      .flatMap(([, e]) => e.offers || []);
    const weights = L.tokenWeights(it.title, offers.map((o) => o.title));
    offers.forEach((o) => rescore(it, o, weights));
    const boosted = offers;
    if (it.pin?.na) it.summary = { found: false, na: true, offers: boosted, sure: [] };
    else if (it.pin?.offer) {
      const o = it.pin.offer;
      it.summary = { found: true, pinned: true, price: o.price, priceOffer: o, rating: o.rating, count: o.count, ratingOffer: o, offers: boosted, sure: [o] };
    } else it.summary = L.summarize(boosted, { sure: SURE, minScore: MIN_SCORE });
    renderBadge(it);
    scheduleApply();
  }

  // ---------- manual pinning ----------
  async function pinOffer(it, offer) {
    it.pin = { offer: { ...forStorage(offer), score: 1 }, ts: Date.now() };
    await store.set(PIN_PREFIX + it.key, it.pin);
    recompute(it);
  }
  async function pinUrl(it, input) {
    const asin = L.extractAsin(input);
    if (!asin) throw new Error('No ASIN found in that link');
    let domain = 'amazon.nl';
    try {
      const host = new URL(input).hostname.replace(/^www\./, '');
      if (STORES.includes(host)) domain = host;
    } catch {}
    it.pending.add('pin');
    renderBadge(it);
    try {
      await pinOffer(it, await fetchAmazonProduct(domain, asin));
    } catch (e) {
      it.errors.pin = e.message;
    } finally {
      it.pending.delete('pin');
      recompute(it);
    }
  }
  async function pinNotAvailable(it) {
    it.pin = { na: true, ts: Date.now() };
    await store.set(PIN_PREFIX + it.key, it.pin);
    recompute(it);
  }
  async function unpin(it) {
    it.pin = null;
    await store.del(PIN_PREFIX + it.key);
    recompute(it);
  }
  function refreshItem(it) {
    it.errors = {};
    for (const src of enabledSources()) enqueue(it, src);
    if (it.pin?.offer?.asin && STORES.includes(it.pin.offer.source)) enqueue(it, it.pin.offer.source, { pinRefresh: true });
  }

  // ---------- popover ----------
  function openFixer(it) {
    closeFixer();
    // Snappy gives every card z-index:1, so later rows would paint over the popover:
    // lift this card above its neighbours while the popover is open.
    if (it.wrap) {
      it.wrap.style.setProperty('z-index', '100000', 'important');
      it.wrap.dataset.sgrLifted = '1';
    }
    const s = it.summary || { offers: [], sure: [] };
    const sureSet = new Set(s.sure || []);
    const offers = [...(s.offers || [])]
      .sort((a, b) => {
        const sa = (b.score ?? 0) >= SURE, sb = (a.score ?? 0) >= SURE;
        if (sa !== sb) return sa ? 1 : -1;
        return sa ? (a.price ?? 1e9) - (b.price ?? 1e9) : (b.score ?? 0) - (a.score ?? 0);
      })
      .slice(0, 25);
    const input = h('input', { type: 'text', placeholder: 'Paste Amazon link (any EU store) or ASIN', class: 'sgr-input' });
    const err = h('div', { class: 'sgr-err' });
    const query = L.buildQueries(it.brand, it.title)[0];
    const pop = h(
      'div',
      { class: 'sgr-pop', onclick: (e) => e.stopPropagation() },
      h('div', { class: 'sgr-pop-head' }, `All offers (${offers.length}): click one to use it`, h('button', { class: 'sgr-x', onclick: closeFixer }, '×')),
      offers.length
        ? h(
            'div',
            { class: 'sgr-cands' },
            offers.map((o) => {
              const sure = sureSet.has(o) || (o.score ?? 0) >= SURE;
              const current = s.priceOffer === o;
              return h(
                'div',
                { class: 'sgr-cand' + (sure ? ' sgr-sure' : '') + (current ? ' sgr-current' : ''), title: o.title },
                o.img ? h('img', { src: o.img, alt: '' }) : h('span', { class: 'sgr-noimg' }),
                h(
                  'button',
                  { class: 'sgr-cand-txt', onclick: () => { closeFixer(); pinOffer(it, o); } },
                  h('span', { class: 'sgr-cand-title' }, o.title),
                  h(
                    'span',
                    { class: 'sgr-cand-meta' },
                    h('b', {}, o.shop || o.source),
                    ' · ',
                    fmtPrice(o.price, o.currency) || 'no price',
                    ' · ',
                    o.rating != null ? `★ ${o.rating} (${fmtCount(o.count)})` : 'no rating',
                    ` · ${Math.round((o.score || 0) * 100)}%`,
                    sure ? ' ✓' : '',
                    o.boosted ? ' (model #)' : '',
                  ),
                ),
                o.url ? h('a', { class: 'sgr-icon', href: o.url, target: '_blank', rel: 'noopener', title: 'Open' }, '↗') : null,
              );
            }),
          )
        : h('div', { class: 'sgr-muted' }, 'No offers found yet.'),
      h(
        'form',
        {
          class: 'sgr-row',
          onsubmit: (e) => {
            e.preventDefault();
            if (!L.extractAsin(input.value)) {
              err.textContent = 'No ASIN found in that link';
              return;
            }
            closeFixer();
            pinUrl(it, input.value);
          },
        },
        input,
        h('button', { class: 'sgr-btn', type: 'submit' }, 'Use'),
      ),
      err,
      h(
        'div',
        { class: 'sgr-row' },
        h('button', { class: 'sgr-btn sgr-btn-ghost', onclick: () => { closeFixer(); pinNotAvailable(it); } }, 'Not available'),
        it.pin ? h('button', { class: 'sgr-btn sgr-btn-ghost', onclick: () => { closeFixer(); unpin(it); } }, 'Back to auto (cheapest)') : null,
        h('a', { class: 'sgr-btn sgr-btn-ghost', href: `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=nl`, target: '_blank', rel: 'noopener' }, 'Google ↗'),
        h('a', { class: 'sgr-btn sgr-btn-ghost', href: `https://www.amazon.nl/s?k=${encodeURIComponent(query)}`, target: '_blank', rel: 'noopener' }, 'Amazon ↗'),
        h('a', { class: 'sgr-btn sgr-btn-ghost', href: `https://www.bol.com/nl/nl/s/?searchtext=${encodeURIComponent(query)}`, target: '_blank', rel: 'noopener' }, 'bol ↗'),
      ),
    );
    it.badge.append(pop);
    setTimeout(() => document.addEventListener('click', closeFixer, { once: true }), 0);
  }
  function closeFixer() {
    document.querySelectorAll('.sgr-pop').forEach((p) => p.remove());
    document.querySelectorAll('[data-sgr-lifted]').forEach((w) => {
      w.style.removeProperty('z-index');
      delete w.dataset.sgrLifted;
    });
    for (const it of items) if (it.dirty) renderBadge(it);
  }

  // ---------- badges ----------
  function renderBadge(it) {
    if (!it.badge) return;
    const b = it.badge;
    if (b.querySelector('.sgr-pop')) {
      it.dirty = true; // don't wipe the popover while the user is in it
      return;
    }
    it.dirty = false;
    b.replaceChildren();
    const s = it.summary;
    const pend = it.pending.size;
    const errs = Object.entries(it.errors || {});
    b.dataset.status = s?.found ? (s.unsure ? 'unsure' : 'done') : pend ? 'loading' : 'notfound';
    const actions = h(
      'span',
      { class: 'sgr-actions' },
      h('button', { class: 'sgr-icon', title: 'See all offers / pick another', onclick: () => openFixer(it) }, '✎'),
      h('button', { class: 'sgr-icon', title: 'Refresh all sources', onclick: () => refreshItem(it) }, '↻'),
    );
    const progress = pend ? h('span', { class: 'sgr-muted sgr-small', title: [...it.pending].join(', ') }, `🔎 ${pend}`) : null;
    const fresh = isNew(it);
    b.toggleAttribute('data-new', fresh);
    if (fresh) b.append(h('div', { class: 'sgr-new', title: `First seen ${new Date(it.firstSeen).toLocaleString('en-GB')}` }, '🆕 New', h('span', {}, ` · first seen ${fmtDate(it.firstSeen)}`)));
    if (s?.found) {
      const po = s.priceOffer;
      b.append(
        h(
          'div',
          { class: 'sgr-line' },
          s.rating != null
            ? h(
                'span',
                { class: 'sgr-rating', title: s.ratingOffer ? `Rating from ${s.ratingOffer.shop}` : '' },
                stars(s.rating),
                h('b', {}, s.rating.toFixed(1)),
                h('span', { class: 'sgr-muted' }, `(${fmtCount(s.count)})`),
              )
            : h('span', { class: 'sgr-muted' }, 'no rating'),
          h('span', { class: 'sgr-price' }, fmtPrice(s.price, po?.currency) || h('span', { class: 'sgr-muted' }, 'no price')),
          progress,
          actions,
        ),
        h(
          'a',
          { class: 'sgr-match' + (s.unsure ? ' sgr-low' : ''), href: po?.url || s.ratingOffer?.url || '#', target: '_blank', rel: 'noopener', title: po?.title || '' },
          s.unsure ? '⚠ unsure: ' : s.pinned ? '📌 ' : '',
          po ? h('b', {}, po.shop || po.source) : null,
          po ? ` · ${po.title}` : s.ratingOffer?.title || '',
        ),
        ...(!s.unsure && !s.pinned && s.sure.length > 1 ? [h('div', { class: 'sgr-small sgr-muted' }, `cheapest of ${s.sure.length} sure offers`)] : []),
      );
    } else if (s?.na) {
      b.append(h('div', { class: 'sgr-line' }, h('span', { class: 'sgr-muted' }, 'Marked as not available'), actions));
    } else if (pend) {
      b.append(h('div', { class: 'sgr-line' }, h('span', { class: 'sgr-muted' }, `🔎 Searching… (${pend} source${pend > 1 ? 's' : ''} left)`), actions));
    } else if (errs.length && !(s?.offers || []).length) {
      b.append(h('div', { class: 'sgr-line' }, h('span', { class: 'sgr-err', title: errs.map((e) => e.join(': ')).join('\n') }, `⚠ ${errs[0][1]}`), actions));
    } else {
      b.append(h('div', { class: 'sgr-line' }, h('span', { class: 'sgr-muted' }, 'No sure match found'), actions));
    }
  }

  // ---------- scanning ----------
  function scan() {
    if (!ready) return;
    // Snappy can mount the grid more than once (hidden copies while re-rendering):
    // use the copy that is on screen, else the last one.
    const grids = [...document.querySelectorAll('[data-testid="product-grid-list"]')];
    const grid = grids.find((g) => g.getClientRects().length) || grids[grids.length - 1];
    if (!grid) return;
    ensurePanel();
    for (const wrap of grid.children) {
      const card = wrap.querySelector('[data-testid="product-card"]');
      if (!card) continue;
      let it = wrapItem.get(wrap);
      if (!it) {
        const title = L.clean(card.querySelector('[data-testid="product-card-title"]')?.textContent);
        if (!title) continue;
        const brand = L.clean(card.querySelector('[data-testid="product-card-brand"]')?.textContent);
        const img = card.querySelector('[data-testid="product-card-image"] img, img')?.src || '';
        const key = normKey(brand, title);
        it = items.find((x) => x.key === key); // one item per gift, even across grid copies
        if (it) it.wrap = wrap;
        else {
          it = { key, brand, title, img, idx: items.length, wrap, src: {}, pin: null, pending: new Set(), errors: {}, summary: null };
          it.firstSeen = list.seen[key] ??= Date.now();
          saveList();
          items.push(it);
          it.badge = h('div', { class: 'sgr-badge', onclick: (e) => e.stopPropagation() });
          renderBadge(it);
          primeItem(it);
        }
        wrapItem.set(wrap, it);
      }
      if (it.badge.parentElement !== wrap) wrap.append(it.badge);
    }
    scheduleApply();
  }

  let scanTimer = null;
  new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- sort & filter ----------
  let applyTimer = null;
  function scheduleApply() {
    clearTimeout(applyTimer);
    applyTimer = setTimeout(apply, 50);
  }

  function valuesOf(it) {
    const s = it.summary;
    if (!s?.found) return { rating: null, count: null, price: null, firstSeen: it.firstSeen };
    return { rating: s.rating ?? null, count: s.count ?? null, price: s.price ?? null, firstSeen: it.firstSeen };
  }

  function apply() {
    const s = settings;
    const minP = parseFloat(String(s.minPrice).replace(',', '.'));
    const maxP = parseFloat(String(s.maxPrice).replace(',', '.'));
    let shown = 0;
    const since = newSince();
    for (const it of items) {
      if (!it.wrap?.isConnected) continue;
      const fresh = isNew(it, since);
      it.wrap.toggleAttribute('data-sgr-new', fresh);
      const v = valuesOf(it);
      const final = it.pending.size === 0;
      let hide = false;
      if (s.minRating > 0 && v.rating != null && v.rating < s.minRating) hide = true;
      if (s.minRating > 0 && final && it.summary?.found && v.rating == null) hide = true;
      if (Number.isFinite(minP) && v.price != null && v.price < minP) hide = true;
      if (Number.isFinite(maxP) && v.price != null && v.price > maxP) hide = true;
      if (s.hideUnmatched && final && (!it.summary?.found || it.summary.unsure)) hide = true;
      if (s.onlyNew && since != null && !fresh) hide = true;
      if (hide) it.wrap.setAttribute('data-sgr-hidden', '1');
      else {
        it.wrap.removeAttribute('data-sgr-hidden');
        shown++;
      }
    }
    const key = {
      'rating-desc': (v) => (v.rating == null ? null : -v.rating * 1e7 - (v.count || 0)),
      'weighted-desc': (v) => (v.rating == null ? null : -L.weightedRating(v.rating, v.count)),
      'count-desc': (v) => (v.count == null ? null : -v.count),
      'price-asc': (v) => v.price,
      'price-desc': (v) => (v.price == null ? null : -v.price),
      'new-first': (v) => -(v.firstSeen || 0),
    }[s.sort];
    const sorted = items.filter((it) => it.wrap?.isConnected);
    if (key) {
      sorted.sort((a, b) => {
        const ka = key(valuesOf(a)), kb = key(valuesOf(b));
        if (ka == null && kb == null) return a.idx - b.idx;
        if (ka == null) return 1;
        if (kb == null) return -1;
        return ka - kb || a.idx - b.idx;
      });
    } else sorted.sort((a, b) => a.idx - b.idx);
    sorted.forEach((it, i) => (it.wrap.style.order = key ? String(i) : ''));
    updatePanel(shown);
  }

  // ---------- panel ----------
  function ensurePanel() {
    if (panel?.isConnected) return;
    const sel = (name, opts) =>
      h(
        'select',
        { class: 'sgr-input', 'data-k': name, onchange: (e) => setSetting(name, e.target.value) },
        opts.map(([v, label]) => h('option', { value: v }, label)),
      );
    panel = h(
      'div',
      { id: 'sgr-panel' },
      h(
        'div',
        { class: 'sgr-panel-head', onclick: () => setSetting('collapsed', !settings.collapsed) },
        h('b', {}, '★ Gift prices'),
        h('span', { class: 'sgr-progress' }),
        h('span', { class: 'sgr-chev' }, '▾'),
      ),
      h(
        'div',
        { class: 'sgr-panel-body' },
        h('div', { class: 'sgr-captcha' }),
        h(
          'label',
          {},
          'Sort',
          sel('sort', [
            ['default', 'Snappy order'],
            ['rating-desc', 'Rating (high → low)'],
            ['weighted-desc', 'Rating weighted by # reviews'],
            ['count-desc', 'Most reviews'],
            ['price-asc', 'Price (low → high)'],
            ['price-desc', 'Price (high → low)'],
            ['new-first', 'Newest first'],
          ]),
        ),
        h('label', {}, 'Min rating', sel('minRating', [['0', 'Any'], ['3.5', '3.5+'], ['4', '4.0+'], ['4.3', '4.3+'], ['4.5', '4.5+'], ['4.7', '4.7+']])),
        h(
          'label',
          {},
          'Price €',
          h(
            'span',
            { class: 'sgr-row' },
            h('input', { class: 'sgr-input sgr-num', 'data-k': 'minPrice', placeholder: 'min', inputmode: 'decimal', oninput: (e) => setSetting('minPrice', e.target.value) }),
            '–',
            h('input', { class: 'sgr-input sgr-num', 'data-k': 'maxPrice', placeholder: 'max', inputmode: 'decimal', oninput: (e) => setSetting('maxPrice', e.target.value) }),
          ),
        ),
        h(
          'label',
          { class: 'sgr-check' },
          h('input', { type: 'checkbox', 'data-k': 'hideUnmatched', onchange: (e) => setSetting('hideUnmatched', e.target.checked) }),
          'Hide items without a sure match',
        ),
        h(
          'label',
          { title: 'Gifts you saw on your first visit to this list are never "new"' },
          'Highlight new',
          sel('newMode', [
            ['off', 'Off'],
            ['visit', 'Since my last visit'],
            ['1', 'Last 24 hours'],
            ['7', 'Last 7 days'],
            ['30', 'Last 30 days'],
          ]),
        ),
        h(
          'label',
          { class: 'sgr-check' },
          h('input', { type: 'checkbox', 'data-k': 'onlyNew', onchange: (e) => setSetting('onlyNew', e.target.checked) }),
          'Only show new gifts',
        ),
        h('div', { class: 'sgr-small sgr-muted sgr-visits' }),
        h(
          'div',
          { class: 'sgr-sources' },
          h('span', { class: 'sgr-muted' }, 'Sources'),
          h(
            'div',
            { class: 'sgr-row' },
            STORES.map((d) =>
              h(
                'label',
                { class: 'sgr-chip' },
                h('input', { type: 'checkbox', 'data-store': d, onchange: (e) => toggleStore(d, e.target.checked) }),
                d.replace('amazon.', '.'),
              ),
            ),
            h(
              'label',
              { class: 'sgr-chip' },
              h('input', { type: 'checkbox', 'data-k': 'bol', onchange: (e) => setSetting('bol', e.target.checked) }),
              'bol.com',
            ),
            h(
              'label',
              { class: 'sgr-chip' },
              h('input', { type: 'checkbox', 'data-k': 'google', onchange: (e) => setSetting('google', e.target.checked) }),
              'Google ads',
            ),
          ),
        ),
        h('label', {}, 'Cache for', sel('ttlDays', [['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['365', '1 year']])),
        h(
          'label',
          { class: 'sgr-check' },
          h('input', { type: 'checkbox', 'data-k': 'autoRun', onchange: (e) => setSetting('autoRun', e.target.checked) }),
          'Look up automatically',
        ),
        h(
          'div',
          { class: 'sgr-row sgr-buttons' },
          h('button', { class: 'sgr-btn', 'data-act': 'pause', onclick: togglePause }, 'Pause'),
          h('button', { class: 'sgr-btn', onclick: lookupMissing, title: 'Look up sources with no fresh cached data' }, 'Look up missing'),
          h('button', { class: 'sgr-btn sgr-btn-ghost', onclick: refreshAll, title: 'Re-fetch everything' }, 'Refresh all'),
          h('button', { class: 'sgr-btn sgr-btn-ghost', onclick: clearCache, title: 'Manual picks are kept' }, 'Clear cache'),
          h('button', { class: 'sgr-btn sgr-btn-ghost', onclick: copyCsv }, 'Copy CSV'),
        ),
      ),
    );
    document.body.append(panel);
    syncPanelInputs();
    updatePanel();
  }

  function syncPanelInputs() {
    if (!panel) return;
    panel.classList.toggle('sgr-collapsed', !!settings.collapsed);
    panel.querySelectorAll('[data-k]').forEach((el) => {
      const v = settings[el.dataset.k];
      if (el.type === 'checkbox') el.checked = !!v;
      else if (document.activeElement !== el) el.value = String(v ?? '');
    });
    panel.querySelectorAll('[data-store]').forEach((el) => (el.checked = settings.stores.includes(el.dataset.store)));
  }

  function updatePanel(shown) {
    if (!panel) return;
    const total = items.length;
    const sure = items.filter((i) => i.summary?.found && !i.summary.unsure).length;
    const visible = shown ?? items.filter((i) => i.wrap?.isConnected && !i.wrap.hasAttribute('data-sgr-hidden')).length;
    let todo = 0;
    for (const ln of lanes.values()) todo += ln.queue.length + (ln.busy ? 1 : 0);
    const since = newSince();
    const nNew = items.filter((i) => isNew(i, since)).length;
    const visits = panel.querySelector('.sgr-visits');
    if (visits && list) {
      visits.textContent =
        `Tracking this list since ${fmtDate(list.firstVisit)}` + (list.prevVisit ? ` · last visit ${new Date(list.prevVisit).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}` : '');
    }
    panel.querySelector('.sgr-progress').textContent =
      `${sure}/${total} sure` + (nNew ? ` · 🆕 ${nNew} new` : '') + (todo ? ` · ${todo} searches left${paused ? ' (paused)' : ''}` : '') + ` · ${visible} shown`;
    panel.querySelector('[data-act="pause"]').textContent = paused ? 'Resume' : 'Pause';
    const cap = panel.querySelector('.sgr-captcha');
    cap.replaceChildren();
    const blocked = [...lanes.entries()].filter(([, ln]) => ln.blocked).map(([src]) => src);
    if (blocked.length) {
      cap.append(
        'Captcha needed on ',
        ...blocked.flatMap((src, i) => [
          i ? ', ' : '',
          helperSite(src)
            ? h(
                'button',
                { class: 'sgr-btn', title: `Switch to the ${src} tab the extension uses`, onclick: () => send({ type: 'helperShow', site: helperSite(src) }) },
                `Show ${src === 'google' ? 'Google' : src} tab`,
              )
            : h('a', { href: `https://www.${src}/`, target: '_blank', rel: 'noopener' }, src),
        ]),
        '. Solve the check there, come back and click ',
        h('button', { class: 'sgr-btn', onclick: resumeBlocked }, 'Resume'),
        '. Other sources keep going.',
      );
    }
  }

  async function saveSettings() {
    await store.set(SETTINGS_KEY, settings);
    syncPanelInputs();
  }

  async function setSetting(k, v) {
    if (k === 'minRating') v = parseFloat(v) || 0;
    if (k === 'ttlDays') v = parseInt(v, 10) || 7;
    settings[k] = v;
    await saveSettings();
    if (k === 'google' || k === 'bol') onSourcesChanged();
    if (k === 'newMode') items.forEach(renderBadge);
    if (k === 'autoRun' && v) lookupMissing();
    scheduleApply();
  }

  async function toggleStore(d, on) {
    settings.stores = on ? [...new Set([...settings.stores, d])] : settings.stores.filter((x) => x !== d);
    await saveSettings();
    onSourcesChanged();
  }

  function onSourcesChanged() {
    const en = new Set(enabledSources());
    for (const [src, ln] of lanes) {
      if (!en.has(src)) {
        for (const t of ln.queue) t.it.pending.delete(src);
        ln.queue.length = 0;
      }
    }
    for (const it of items) primeItem(it);
  }

  function togglePause() {
    paused = !paused;
    pumpAll();
  }
  function resumeBlocked() {
    for (const ln of lanes.values()) ln.blocked = false;
    paused = false;
    pumpAll();
  }
  function lookupMissing() {
    if (paused) paused = false;
    for (const it of items) primeItem(it);
  }
  function refreshAll() {
    paused = false;
    for (const it of items) refreshItem(it);
  }
  async function clearCache() {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((k) => [CACHE_PREFIX, ...OLD_PREFIXES].some((p) => k.startsWith(p))));
    for (const ln of lanes.values()) ln.queue.length = 0;
    for (const it of items) {
      it.src = {};
      it.errors = {};
      it.pending.clear();
      primeItem(it);
    }
  }
  async function copyCsv() {
    // Titles and URLs come from shop pages: neutralise spreadsheet formulas (=, +, -, @).
    const esc = (s) => {
      let v = String(s ?? '');
      if (typeof s !== 'number' && /^[=+\-@\t\r]/.test(v)) v = "'" + v;
      return `"${v.replace(/"/g, '""')}"`;
    };
    const rows = [['Brand', 'Snappy title', 'Rating', 'Reviews', 'Cheapest price', 'Shop', 'Product title', 'URL', 'Sure offers', 'Unsure', 'First seen', 'New'].map(esc).join(',')];
    for (const it of items) {
      const s = it.summary?.found ? it.summary : null;
      const po = s?.priceOffer;
      rows.push([it.brand, it.title, s?.rating, s?.count, s?.price, po?.shop, po?.title, po?.url, s?.sure?.length, s?.unsure ? 'yes' : '', it.firstSeen ? new Date(it.firstSeen).toISOString().slice(0, 10) : '', isNew(it) ? 'yes' : ''].map(esc).join(','));
    }
    await navigator.clipboard.writeText(rows.join('\n'));
    const btn = [...panel.querySelectorAll('button')].find((x) => x.textContent === 'Copy CSV');
    if (btn) {
      btn.textContent = 'Copied!';
      setTimeout(() => (btn.textContent = 'Copy CSV'), 1500);
    }
  }

  // ---------- boot ----------
  (async () => {
    const s = await store.get(SETTINGS_KEY);
    settings = { ...DEFAULTS, ...(s || {}) };
    // one-time cleanup of v1 cache entries
    const all = await chrome.storage.local.get(null);
    const old = Object.keys(all).filter((k) => OLD_PREFIXES.some((p) => k.startsWith(p)));
    if (old.length) await chrome.storage.local.remove(old);
    // Visits to this gift list: a gap of VISIT_GAP+ starts a new visit.
    const now = Date.now();
    list = (await store.get(LIST_PREFIX + listId)) || { firstVisit: now, lastVisit: now, prevVisit: null, seen: {} };
    list.seen ||= {};
    if (now - list.lastVisit > VISIT_GAP) list.prevVisit = list.lastVisit;
    list.lastVisit = now;
    await store.set(LIST_PREFIX + listId, list);
    // Keep lastVisit current while the page stays open.
    setInterval(() => {
      list.lastVisit = Date.now();
      saveList();
    }, 5 * 60e3);
    ready = true;
    scan();
  })();
})();
