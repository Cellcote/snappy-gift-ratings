// Builds browser-specific copies of the extension into dist/<browser>/.
// No dependencies: `node scripts/build.mjs` (optionally `chrome` or `firefox`).
// The source manifest.json is the Chrome one (so "Load unpacked" on the repo works);
// the Firefox build swaps the service worker for an event page and adds gecko settings.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['background.js', 'content.css', 'content.js', 'helper.js', 'lib.js', 'icons', 'LICENSE'];
const GECKO_ID = 'snappy-gift-ratings@cellcote.github.io';

const base = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

const variants = {
  chrome: (m) => m,
  firefox: (m) => {
    const out = { ...m, background: { scripts: [m.background.service_worker] } };
    out.browser_specific_settings = {
      gecko: {
        id: GECKO_ID,
        strict_min_version: '128.0',
        data_collection_permissions: { required: ['none'] },
      },
    };
    return out;
  },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(variants);
for (const name of wanted) {
  if (!variants[name]) throw new Error(`unknown target ${name}`);
  const out = join(root, 'dist', name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of FILES) cpSync(join(root, f), join(out, f), { recursive: true });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(variants[name](structuredClone(base)), null, 2) + '\n');
  console.log(`built dist/${name} (v${base.version})`);
}
