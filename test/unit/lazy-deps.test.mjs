// The skill's heavy dependencies (Lighthouse, Playwright + Chromium, ~870 MB) load on first use, so its
// scripts import, and the unit tests run, on a fresh clone before `npm run setup`. A static check, because
// on a machine that already ran setup the imports would succeed and hide a regression.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HEAVY = ['lighthouse', 'playwright', 'chrome-launcher', 'pixelmatch', 'pngjs'];
const scripts = fileURLToPath(new URL('../../skills/siteproof/scripts/', import.meta.url));

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : files(join(dir, e.name))) : e.name.endsWith('.mjs') ? [join(dir, e.name)] : []);
}

test('no script imports a heavy dependency at the top level', () => {
  const bad = [];
  for (const f of files(scripts)) {
    for (const m of readFileSync(f, 'utf8').matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
      if (HEAVY.some(h => m[1] === h || m[1].startsWith(`${h}/`))) bad.push(`${f.slice(scripts.length)}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, []);
});
