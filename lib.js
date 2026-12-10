// Pure helpers: Amazon HTML parsing, number parsing, query building, matching.
// No chrome.* usage here so this file can be tested by injecting it into any page.
(function (root) {
  'use strict';

  const clean = (s) => (s || '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim();

  function parseRating(txt) {
    const m = clean(txt).match(/(\d+(?:[.,]\d+)?)/);
    if (!m) return null;
    const v = parseFloat(m[1].replace(',', '.'));
    return v >= 0 && v <= 5 ? v : null;
  }

  function parseCount(txt) {
    const t = clean(txt).replace(/[()]/g, '');
    const k = t.match(/^(\d+(?:[.,]\d+)?)\s*([KkMm])\b/);
    if (k) return Math.round(parseFloat(k[1].replace(',', '.')) * (/k/i.test(k[2]) ? 1e3 : 1e6));
    const m = t.match(/\d[\d.,\s]*/);
    if (!m) return null;
    const n = parseInt(m[0].replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) ? n : null;
  }

  const CURRENCY = { '€': 'EUR', '£': 'GBP', '$': 'USD', EUR: 'EUR', GBP: 'GBP', USD: 'USD' };

  function parsePrice(txt) {
    const t = clean(txt);
    if (!t) return null;
    const cm = t.match(/€|£|\$|EUR|GBP|USD/);
    let num = t.replace(/[^\d.,]/g, '');
    if (!num) return null;
    const lastDot = num.lastIndexOf('.'), lastComma = num.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      const dec = lastDot > lastComma ? '.' : ',';
      num = num.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
    } else if (lastComma >= 0 || lastDot >= 0) {
      // Only one kind of separator: decimal if followed by exactly 2 digits, else thousands.
      const sep = lastComma >= 0 ? ',' : '.';
      const parts = num.split(sep);
      const tail = parts[parts.length - 1];
      num = tail.length === 2 ? parts.slice(0, -1).join('') + '.' + tail : parts.join('');
    }
    const value = parseFloat(num);
    if (!Number.isFinite(value)) return null;
    return { value, currency: cm ? CURRENCY[cm[0]] : null };
  }

  function isCaptcha(html) {
    return /validateCaptcha|Type the characters you see in this image|api-services-support@amazon\.com/i.test(html);
  }

  const COUNT_WORDS = /(ratings?|reviews?|beoordelingen|beoordeling|recensies|Bewertungen|Rezensionen|évaluations|commentaires)/i;
  const STARS_WORDS = /(out of|van 5|von 5|sur 5|stars|sterren|Sternen|étoiles)/i;

  function parseSearch(html, domain) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const out = [];
    for (const r of doc.querySelectorAll('div[data-component-type="s-search-result"][data-asin]')) {
      const asin = r.getAttribute('data-asin');
      if (!asin) continue;
      const rawTitle = clean([...r.querySelectorAll('h2')].map((h) => h.getAttribute('aria-label') || h.textContent).join(' '));
      const SP_RE = /\b(Sponsored Ad|Gesponsorde advertentie|Gesponsert|Sponsorisé|Annuncio sponsorizzato|Anuncio patrocinado)\s*[-–]\s*/gi;
      const adLabel = SP_RE.test(rawTitle);
      const title = clean(rawTitle.replace(SP_RE, ' '));
      const rating = parseRating(r.querySelector('i[class*="a-star"] .a-icon-alt, span.a-icon-alt')?.textContent);
      let count = null;
      const labels = [...r.querySelectorAll('[aria-label]')].map((e) => clean(e.getAttribute('aria-label')));
      const cl = labels.find((a) => /^\(?\d/.test(a) && COUNT_WORDS.test(a) && !STARS_WORDS.test(a));
      if (cl) count = parseCount(cl);
      if (count == null) {
        const el = r.querySelector('a[href*="customerReviews"] span, span.s-underline-text');
        if (el && /^\(?[\d.,\sKkMm]+\)?$/.test(clean(el.textContent))) count = parseCount(el.textContent);
      }
      const price = parsePrice(r.querySelector('.a-price:not(.a-text-price) .a-offscreen')?.textContent);
      const sponsored =
        adLabel || !!r.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text') || /AdHolder/.test(r.className);
      const img = r.querySelector('img.s-image')?.getAttribute('src') || null;
      out.push({
        asin,
        title,
        rating,
        count,
        price: price?.value ?? null,
        currency: price?.currency ?? null,
        sponsored,
        img,
        url: `https://www.${domain}/dp/${asin}`,
      });
    }
    return out;
  }

  function parseProduct(html, domain, asin) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = clean(doc.querySelector('#productTitle')?.textContent);
    const rating = parseRating(
      doc.querySelector('#acrPopover')?.getAttribute('title') ||
        doc.querySelector('#acrPopover .a-icon-alt, [data-hook="rating-out-of-text"], #averageCustomerReviews .a-icon-alt')
          ?.textContent,
    );
    const count = parseCount(doc.querySelector('#acrCustomerReviewText')?.textContent);
    let price = null;
    for (const sel of [
      '#corePrice_feature_div .a-price .a-offscreen',
      '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
      '#apex_desktop .a-price .a-offscreen',
      '#price_inside_buybox',
      '.a-price .a-offscreen',
    ]) {
      price = parsePrice(doc.querySelector(sel)?.textContent);
      if (price) break;
    }
    const imgEl = doc.querySelector('#landingImage, #imgBlkFront');
    const img = imgEl?.getAttribute('src') || null;
    if (!title) return null;
    return {
      asin,
      title,
      rating,
      count,
      price: price?.value ?? null,
      currency: price?.currency ?? null,
      sponsored: false,
      img,
      url: `https://www.${domain}/dp/${asin}`,
    };
  }

  // ---- Google sponsored products (shopping ads) ----

  function isGoogleBlock(html, url) {
    if (/\/sorry\//.test(url || '') || /id="captcha-form"|detected unusual traffic|unusual traffic from your computer/i.test(html)) return true;
    // The "JavaScript required" gate page. Normal result pages also contain this text in a
    // <noscript> fallback, so only treat it as a block when there are no results at all.
    const jsGate = /if you are not redirected within a few seconds|\/httpservice\/retry\/enablejs/i.test(html);
    return jsGate && !/pla-unit|id="search"|id="rso"/.test(html);
  }

  const AGGREGATOR = /(^|\.)(google|channable|kelkoo|googleadservices|doubleclick)\./i;

  // bol.com search page. Each result is an "@container" block with an h2 title, a
  // rating aria-label ("Gemiddeld 4.4 van de 5 sterren uit 43 reviews") and a
  // screen-reader price ("De prijs van dit product is '50' euro en '40' cent").
  function isBolBlock(html, status) {
    if (status === 403 || status === 429) return true;
    if (/\/nl\/nl\/p\/[^"']+\/\d+\//.test(html)) return false; // has products
    // Bot check: tiny "Powered and protected by ..." page or an explicit captcha.
    return /captcha|ben je een robot|are you a robot|access denied|powered and protected by/i.test(html) || html.length < 20000;
  }

  function parseBol(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const pid = (h) => (h || '').match(/\/p\/[^/]+\/(\d+)/)?.[1];
    const out = [];
    const seen = new Set();
    for (const h2 of doc.querySelectorAll('h2')) {
      // Walk up to the largest ancestor that still holds only this one product.
      let card = h2;
      while (
        card.parentElement &&
        new Set([...card.parentElement.querySelectorAll('a[href*="/p/"]')].map((a) => pid(a.getAttribute('href')))).size <= 1
      ) {
        card = card.parentElement;
      }
      const href = [...card.querySelectorAll('a[href*="/p/"]')].map((a) => a.getAttribute('href')).find(pid);
      const id = pid(href);
      if (!id || seen.has(id)) continue;
      const text = card.textContent;
      const pm = text.match(/De prijs van dit product is '(\d+)' euro(?: en '(\d+)' cent)?/);
      if (!pm) continue;
      seen.add(id);
      let title = clean(h2.textContent);
      const brand = clean(card.querySelector('a[href*="/b/"], a[href*="/brand/"]')?.textContent);
      if (brand && !title.toLowerCase().includes(brand.toLowerCase())) title = `${brand} ${title}`;
      const rl = [...card.querySelectorAll('[aria-label]')]
        .map((e) => e.getAttribute('aria-label'))
        .find((a) => /van de 5 sterren/i.test(a));
      const rm = rl?.match(/([\d.,]+)\s+van de 5 sterren(?:\s+uit\s+([\d.]+))?/i);
      const img = [...card.querySelectorAll('img[src]')].map((i) => i.getAttribute('src')).find((s) => /^https:\/\/media\.s-bol\.com\//.test(s)) || null;
      out.push({
        source: 'bol.com',
        shop: 'bol.com',
        title,
        rating: rm ? parseFloat(rm[1].replace(',', '.')) : null,
        count: rm?.[2] ? parseInt(rm[2].replace(/\./g, ''), 10) : null,
        price: parseInt(pm[1], 10) + (pm[2] ? parseInt(pm[2], 10) / 100 : 0),
        currency: 'EUR',
        url: new URL(href, 'https://www.bol.com').href,
        img,
        asin: null,
        sponsored: /Gesponsord/.test(text),
      });
    }
    return out;
  }

  function parseGoogle(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // Images are injected by inline scripts: var s='data:image/...';var ii=['dimg_x', ...];
    const imgById = new Map();
    for (const m of html.matchAll(/var s='(data:image\/[a-z]+;base64,[^']+)';var ii=\[([^\]]*)\]/g)) {
      const data = m[1].replace(/\\x3d/g, '=');
      for (const id of m[2].matchAll(/'([^']+)'/g)) imgById.set(id[1], data);
    }
    const out = [];
    const seen = new Set();
    for (const u of doc.querySelectorAll('.pla-unit')) {
      const leaves = [...u.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && clean(e.textContent))
        .map((e) => clean(e.textContent));
      const shopEl = u.querySelector('[aria-label^="From "]');
      const shop = clean(shopEl?.textContent) || u.getAttribute('data-dtld') || '';
      const priceTxt = leaves.find((t) => /^(€|EUR)\s?\d/.test(t));
      const price = parsePrice(priceTxt);
      const title = leaves.find(
        (t) =>
          t.length >= 8 &&
          t !== shop &&
          !/^(€|EUR|\(|\+)/.test(t) &&
          !/^(By |From |Free|Sale$|Sponsored|\d+-day returns|.*more offers$|.*delivery)/i.test(t),
      );
      if (!title || !price) continue;
      const ratedLabel = [...u.querySelectorAll('[aria-label]')]
        .map((e) => e.getAttribute('aria-label'))
        .find((a) => /^Rated\s/i.test(a));
      const rating = ratedLabel ? parseRating(ratedLabel.replace(/^Rated\s*/i, '')) : null;
      const countTxt = (ratedLabel && ratedLabel.match(/\(([\d.,\sKk]+)\)/)?.[1]) || leaves.find((t) => /^\([\d.,\sKk]+\)$/.test(t));
      const count = rating != null && countTxt ? parseCount(countTxt) : null;
      const url =
        [...u.querySelectorAll('a[href]')]
          .map((a) => a.getAttribute('href'))
          .find((h) => /^https?:\/\//.test(h) && !AGGREGATOR.test(new URL(h).hostname)) || null;
      const imgId = u.querySelector('img[id^="dimg_"]')?.id;
      const key = `${shop}|${title}|${price.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        source: 'google',
        shop,
        title,
        rating,
        count,
        price: price.value,
        currency: price.currency || 'EUR',
        url,
        img: imgId ? imgById.get(imgId) || null : null,
        asin: url ? extractAsin(url) : null,
        sponsored: true,
      });
    }
    return out;
  }

  // ---- combine offers from all sources ----
  // anchor = best-scoring offer. "sure" = close to the anchor (within `band`), same ASIN,
  // or carrying the Snappy model number. Price = cheapest sure offer, ignoring prices
  // below 40% of the sure offers' median (leftover accessories / parts). Rating = most-reviewed sure offer.
  function summarize(offers, { sure = 0.6, minScore = 0.35, band = 0.15 } = {}) {
    const all = offers.filter(Boolean);
    const ranked = [...all].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.count || 0) - (a.count || 0));
    const anchor = ranked[0];
    if (!anchor || (anchor.score ?? 0) < minScore) return { found: false, offers: all, sure: [] };
    let sureOffers, unsure = false;
    if ((anchor.score ?? 0) < sure) {
      sureOffers = [anchor];
      unsure = true;
    } else {
      const cut = Math.max(sure, anchor.score - band);
      sureOffers = all.filter(
        (o) =>
          (o.score ?? 0) >= cut ||
          (anchor.asin && o.asin === anchor.asin) ||
          (o.modelHit && (o.score ?? 0) >= sure),
      );
    }
    let priced = sureOffers.filter((o) => o.price != null && (!o.currency || o.currency === 'EUR'));
    if (priced.length >= 2) {
      const ps = priced.map((o) => o.price).sort((a, b) => a - b);
      const median = ps[Math.floor(ps.length / 2)]; // upper median: with 2 offers, compare to the higher
      priced = priced.filter((o) => o.price >= median * 0.4);
    }
    const priceOffer = priced.sort((a, b) => a.price - b.price)[0] || null;
    const ratingOffer =
      sureOffers
        .filter((o) => o.rating != null)
        .sort((a, b) => (b.count || 0) - (a.count || 0) || (b.score || 0) - (a.score || 0))[0] || null;
    return {
      found: true,
      unsure,
      anchor,
      price: priceOffer?.price ?? null,
      priceOffer,
      rating: ratingOffer?.rating ?? null,
      count: ratingOffer?.count ?? null,
      ratingOffer,
      sure: unsure ? [] : sureOffers,
      offers: all,
    };
  }

  function extractAsin(input) {
    const s = (input || '').trim();
    if (/^[A-Z0-9]{10}$/i.test(s)) return s.toUpperCase();
    const m = s.match(/(?:\/dp\/|\/gp\/product\/|\/product\/|[?&]asin=)([A-Z0-9]{10})/i);
    return m ? m[1].toUpperCase() : null;
  }

  // ---- matching ----

  const STOP = new Set(
    ('the and with for of in to a an by set new ' +
      'van met voor de het en een ' +
      'mit und für der die das ein eine ' +
      'avec pour le la les et des du').split(' '),
  );

  function tokens(s) {
    return (s || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/(\d)[.,](\d)/g, '$1$2')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((t) => t.length > 1 && !STOP.has(t));
  }

  const BAD_BRAND = /\b(ltd|limited|gmbh|b\.?v|inc|llc|corp|s\.?a|srl|spa|plc)\b|\(\d{4}\)/i;

  function buildQueries(brand, title) {
    const t = clean(title).replace(/[–—]/g, '-');
    const b = clean(brand);
    const bFirst = tokens(b)[0];
    let q1 = t;
    if (b && !BAD_BRAND.test(b) && bFirst && !tokens(t).includes(bFirst)) q1 = `${b} ${t}`;
    q1 = q1.split(' ').slice(0, 12).join(' ');
    const head = t.split(/\s[-–]\s|[:,(]/)[0];
    let q2 = head.split(' ').slice(0, 6).join(' ');
    if (b && !BAD_BRAND.test(b) && bFirst && !tokens(q2).includes(bFirst)) q2 = `${b} ${q2}`;
    return [...new Set([q1, q2].map(clean).filter(Boolean))];
  }

  const hasTok = (bSet, bArr, t) =>
    bSet.has(t) || (t.length > 3 && bArr.some((x) => x.length > 3 && (x.startsWith(t) || t.startsWith(x))));

  // Per-gift token weights: words every offer shares ("lamp", "led", the brand) say little;
  // words only a few offers have ("transloetje") are what tells products apart.
  function tokenWeights(snappyTitle, offerTitles) {
    const a = [...new Set(tokens(snappyTitle))];
    const sets = offerTitles.map((t) => {
      const arr = tokens(t);
      return [new Set(arr), arr];
    });
    const w = new Map();
    for (const t of a) {
      const df = sets.length ? sets.filter(([bs, ba]) => hasTok(bs, ba, t)).length / sets.length : 0;
      w.set(t, (/\d/.test(t) ? 2 : 1) * (0.5 + 1.5 * (1 - df)));
    }
    return w;
  }

  function textSim(snappyTitle, brand, amzTitle, weights) {
    const a = [...new Set(tokens(snappyTitle))];
    const bArr = tokens(amzTitle);
    const b = new Set(bArr);
    if (!a.length || !b.size) return 0;
    let hit = 0, tot = 0;
    for (const t of a) {
      const w = weights?.get(t) ?? (/\d/.test(t) ? 2 : 1); // model numbers / sizes matter more
      tot += w;
      if (hasTok(b, bArr, t)) hit += w;
    }
    let s = hit / tot;
    // Brand check: bonus when the offer title has it, penalty when it doesn't.
    const bt = tokens(brand).filter((x) => !BAD_BRAND.test(x) && x.length > 2)[0];
    if (bt) s = b.has(bt) || bArr.some((x) => x.startsWith(bt)) ? Math.min(1, s + 0.1) : s * 0.65;
    else s *= 0.85; // no brand known: generic titles match too many products
    // Very short titles (e.g. "Charcuterie Basket") match too easily.
    if (a.length < 4) s *= 0.6 + 0.1 * a.length;
    return s;
  }

  // Accessories, spare parts and refurbished units of the product (unless the Snappy title is one).
  const ACCESSORY_WORDS =
    /\b(replacement|spare|compatible|accessor(y|ies)|ear ?pads?|cushions?|tray|spacers?|filters?|refills?|adapter|sanding sheets?|whisks?|dough hooks?|ersatz\w*|zubeh\w*|vervang\w*|rechange|renewed|refurbished|reconditionn\w*|generalüberholt|gebraucht|used|bac|récupérateur|recuperateur|lekbak|opvangbak|auffang\w*|onderdel\w*|pièces? détachées?|covers?|hoes|housse|etui|sleeve|protector)\b/gi;

  function isAccessory(snappyTitle, brand, offerTitle) {
    const st = (snappyTitle || '').toLowerCase();
    for (const m of (offerTitle || '').matchAll(ACCESSORY_WORDS)) if (!st.includes(m[0].toLowerCase())) return true;
    const bt = tokens(brand).filter((x) => !BAD_BRAND.test(x) && x.length > 2)[0];
    const names = [bt, ...tokens(snappyTitle).slice(0, 1)].filter(Boolean);
    for (const n of new Set(names)) {
      if (new RegExp(`\\b(for|voor|für|fur|pour|per|para|compatible with|suitable for|geschikt voor|passend für)\\s+(the\\s+)?${n}`, 'i').test(offerTitle)) return true;
    }
    return false;
  }

  function hashSim(h1, h2) {
    if (!h1 || !h2 || h1.length !== h2.length) return null;
    let d = 0;
    for (let i = 0; i < h1.length; i++) if (h1[i] !== h2[i]) d++;
    return 1 - d / h1.length;
  }

  // Combined score. Text dominates; the image is mostly positive evidence: a near-identical
  // photo means same product, but the same product often has a different photo.
  function combinedScore(text, imgSim) {
    let s = text * 0.85;
    if (imgSim != null) {
      if (imgSim >= 0.92) s += 0.15;
      else if (imgSim >= 0.85) s += 0.08;
      else if (imgSim >= 0.75) s += 0.03;
      else if (imgSim < 0.6) s -= 0.05;
    }
    return Math.max(0, Math.min(1, s));
  }

  // Model numbers / article codes: "bg90f5", "76274", "wfc710n" (not units like "100w" or "20000mah").
  const UNIT = /^\d+(mah|w|kw|ml|cl|l|cm|mm|m|v|g|kg|gb|tb|pcs|pc|st|x|ct|k|pa|db|hz|mp|in|inch|cup)$/;
  function modelTokens(s) {
    return tokens(s).filter(
      (t) =>
        /\d/.test(t) &&
        !UNIT.test(t) &&
        (/^\d{5,}$/.test(t) || (/[a-z]/.test(t) && t.length >= 3)), // 76274 / d12 / pq22 / bg90f5
    );
  }

  // Model info from the Snappy title: article codes (76274, c710n, bg90f5) and
  // series+number compounds written like "MultiMix 5", "PSM 100 A", "ZB-7", "HS 80".
  function modelInfo(title) {
    const codes = modelTokens(title);
    const compounds = [];
    const re = /\b([A-Za-z]*[A-Z][a-z]*[A-Z][A-Za-z]*|[A-Z]{2,})[\s-]?(\d{1,4})\b/g;
    for (const m of (title || '').matchAll(re)) {
      const base = m[1].toLowerCase();
      if (/^(led|usb|xl|xxl|dc|cm|mm|ml)$/.test(base)) continue;
      compounds.push({ base, num: m[2], code: base + m[2] });
    }
    return { codes, compounds };
  }

  const compact = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

  // hit: offer contains one of the Snappy model codes.
  // conflict: offer has the same series with a different number (MultiMix 3 vs MultiMix 5).
  function modelAdjust(info, offerTitle) {
    const c = compact(offerTitle);
    const hit = info.codes.some((code) => c.includes(code)) || info.compounds.some((m) => c.includes(m.code));
    let conflict = false;
    if (!hit) {
      for (const m of info.compounds) {
        const nums = [...c.matchAll(new RegExp(m.base + '(\\d{1,4})', 'g'))].map((x) => x[1]);
        if (nums.length && !nums.some((n) => n.startsWith(m.num))) conflict = true;
      }
    }
    return { hit, conflict };
  }

  function brandToken(brand) {
    return tokens(brand).filter((x) => !BAD_BRAND.test(x) && x.length > 2)[0] || null;
  }

  function weightedRating(rating, count, prior = 4.0, weight = 50) {
    if (rating == null) return null;
    const n = count || 0;
    return (prior * weight + rating * n) / (weight + n);
  }

  root.SGR = {
    clean,
    parseRating,
    parseCount,
    parsePrice,
    isCaptcha,
    parseSearch,
    parseProduct,
    extractAsin,
    isGoogleBlock,
    parseGoogle,
    isBolBlock,
    parseBol,
    summarize,
    tokens,
    buildQueries,
    textSim,
    tokenWeights,
    isAccessory,
    hashSim,
    combinedScore,
    modelTokens,
    modelInfo,
    modelAdjust,
    brandToken,
    weightedRating,
  };
})(typeof window !== 'undefined' ? window : self);
