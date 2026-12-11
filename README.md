# ⭐ Snappy Gift Ratings

A browser extension (Chrome and Firefox) that adds **star ratings, review counts and
the cheapest sure price** to the gift options on a `gift.snappy.com/choose/...` page,
with sorting and filtering.

Not affiliated with Snappy, Amazon, bol.com or Google.

## Install

Grab the latest build from [Releases](https://github.com/Cellcote/snappy-gift-ratings/releases/latest).

- **Chrome / Edge / Brave**: unzip `snappy-gift-ratings-chrome-*.zip`, open
  `chrome://extensions`, enable **Developer mode**, then **Load unpacked** and pick the folder.
- **Firefox** (128+): open the signed `.xpi` if the release has one. Otherwise load the
  unsigned `.xpi` from `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.

From source: Chrome can load this repo folder directly (**Load unpacked**). For Firefox,
run `node scripts/build.mjs` and load `dist/firefox/manifest.json` as a temporary add-on.

Then open your Snappy gift link and click through to the gift grid.

## Sources

Each gift is searched on every enabled source in parallel (one queue per source,
each with its own rate limit):

- **Amazon** stores: `.nl`, `.de`, `.fr`, `.com.be` (on by default), `.it`, `.es`.
  Uses your normal Amazon cookies, English titles (`language=en_GB`).
- **bol.com**: search results with rating, review count and price.
- **Google sponsored products** (the shopping ads carousel, `gl=nl`): prices from all
  shops (Coolblue, MediaMarkt, Praxis, …).

Google and bol.com only serve results to sessions that run their JavaScript / bot
checks, so the extension opens **one inactive tab per site** and runs the searches
from inside it (`helper.js`). The tab closes when that queue is done.

## Matching

Every offer gets a score from:

- **title similarity**, where words that tell offers apart count more than
  words they all share ("Transloetje" vs "lamp"), plus a brand check;
- **model numbers** from the Snappy title ("MultiMix 5", "PSM 100 A", "76274", "ZB-7"):
  bonus when present, heavy penalty for the same series with another number;
- **image similarity** (perceptual hash) as positive evidence only: a near-identical
  photo boosts, a different photo barely matters;
- penalties for **accessories / spare parts / refurbished** ("replacement ear pads",
  "juice tray", "for Tefal", "Renewed", …) unless the Snappy title is one.

"Sure" offers are those within 0.15 of the best match (min 0.6), the same ASIN, or
carrying the model number. The badge shows the **cheapest sure offer** (prices below
40% of the median are ignored) and the rating of the sure offer with most reviews.
Nothing sure → best guess marked "⚠ unsure".

## Using it

- Panel (bottom left): sort by rating, weighted rating, # reviews or price; filter on
  min rating and price range; hide items without a sure match; toggle sources; copy CSV.
- Per card: **✎** shows all offers from all sources (sure ones green, current one
  marked). Click one to pin it, paste an Amazon link, or mark "Not available".
  **↻** refreshes that gift.
- **New gifts**: the extension remembers when it first saw each gift on a list.
  "Highlight new" (since your last visit, or the last 24 h / 7 / 30 days) outlines
  new gifts in green with a "🆕 New · first seen …" tag; "Only show new gifts" and
  the "Newest first" sort narrow it down. Gifts from your first visit to a list are
  the baseline, so nothing is "new" on day one. A visit starts after 30 minutes away.
- If a source shows a captcha, only that source pauses. Click **Show … tab** (or the
  store link), solve it, and press **Resume**.

## Cache

Extension local storage, per source per gift (default 7 days). Only raw signals are
cached (titles, prices, image similarity), and scores are recomputed on load, so tuning
the matcher doesn't need a re-fetch. Pins never expire and survive "Clear cache".

## Development

```sh
node --test "test/*.test.mjs"   # unit tests for lib.js
node scripts/build.mjs          # dist/chrome and dist/firefox
```

`manifest.json` is the Chrome manifest. The build makes the Firefox one (event page
instead of service worker, `browser_specific_settings.gecko`).

### Releasing

1. Bump `version` in `manifest.json`.
2. Optionally write `.github/release-notes/vX.Y.Z.md`; otherwise notes are generated.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The [Release workflow](.github/workflows/release.yml) tests, builds, lints the Firefox
build with `web-ext`, and publishes the Chrome `.zip` and Firefox `.xpi`. With the repo
secrets `AMO_JWT_ISSUER` / `AMO_JWT_SECRET` (addons.mozilla.org API keys) it also
attaches a Mozilla-signed `.xpi`.

## Files

- `manifest.json`: MV3 manifest (Chrome; Firefox variant is generated)
- `background.js`: Amazon fetches, image hashing, helper tabs
- `helper.js`: runs in the Google / bol.com helper tabs, does same-origin searches
- `lib.js`: pure parsing / matching helpers (tested in Node)
- `content.js` / `content.css`: UI and source queues on the Snappy page
- `scripts/build.mjs`: per-browser builds
