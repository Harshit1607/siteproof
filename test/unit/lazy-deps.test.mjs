// The skill's heavy dependencies (Lighthouse, Playwright + Chromium, ~870 MB) load on first use, so its
// scripts import, and the unit tests run, on a fresh clone before `npm run setup`. Checked on a copy of the
// scripts in a temp folder, where no node_modules is reachable even on a machine that already ran setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scripts = fileURLToPath(new URL('../../skills/siteproof/scripts/', import.meta.url));

test('the scripts import and their pure helpers work without the skill\'s dependencies installed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siteproof-nodeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(scripts, join(dir, 'scripts'), { recursive: true });
  const url = (f) => pathToFileURL(join(dir, 'scripts', f)).href;
  const probe = `
    const m = await import(${JSON.stringify(url('measure.mjs'))});
    const s = await import(${JSON.stringify(url('screenshot.mjs'))});
    const c = await import(${JSON.stringify(url('checks/run.mjs'))});
    const out = {
      chrome: m.pickChrome({ env: {}, wsl: false, installations: ['/usr/bin/chrome'], fallback: () => 'x' }),
      shot: s.shotName('/about', 390),
      runChecks: typeof c.runChecks,
    };
    // The heavy dependency is only needed, and only reported missing, when a browser is actually used.
    try { await s.diffImages('a.png', 'b.png'); out.diff = 'ran'; } catch (e) { out.diff = e.code; }
    console.log(JSON.stringify(out));
  `;
  writeFileSync(join(dir, 'probe.mjs'), probe);
  const r = spawnSync(process.execPath, [join(dir, 'probe.mjs')], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { chrome: '/usr/bin/chrome', shot: 'about@390.png', runChecks: 'function', diff: 'ERR_MODULE_NOT_FOUND' });
});

