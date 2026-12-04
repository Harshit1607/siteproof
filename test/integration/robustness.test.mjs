// SP-07 / SP-08: pages that never settle, hidden lazy images and sites that refuse to answer must give a
// bounded run and an honest "couldn't measure", never a hang, a false failure or a clean bill of health.
// Needs Playwright's Chromium (npm run setup), not the fixture.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../../skills/siteproof/scripts/checks/run.mjs';
import { capture } from '../../skills/siteproof/scripts/screenshot.mjs';

const runMjs = fileURLToPath(new URL('../../skills/siteproof/scripts/checks/run.mjs', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'); // 1×1
const html = (head, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const servers = [];
let tmp;

function serve(handler) {
  return new Promise((resolve) => {
    const s = createServer(handler).listen(0, '127.0.0.1', () => { servers.push(s); resolve(`http://127.0.0.1:${s.address().port}`); });
  });
}

let site, polling, blocked;
before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'siteproof-robust-'));
  site = await serve((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/img.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(png); }
    if (p === '/lazy') {
      res.writeHead(200, { 'content-type': 'text/html' });
      // A closed mobile menu / inactive tab: the lazy image has no layout box, so it never loads.
      return res.end(html('<title>Lazy</title>', '<h1>Lazy</h1><p>Visible text.</p><div style="display:none"><img loading="lazy" alt="" src="/img.png?hidden"></div><img alt="" src="/img.png">'));
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end(html('<title>404</title>', '<h1>Not found</h1>'));
  });
  // Analytics beacons / chat widgets: the page keeps the network busy forever.
  polling = await serve((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/ping') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (p !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html('<title>Poll</title><meta name="description" content="d"><link rel="canonical" href="https://poll.example/">',
      '<h1>Polling page</h1><p>Some server-rendered words that are there with or without JavaScript.</p><script>setInterval(() => fetch("/ping?" + Date.now()), 200)</script>'));
  });
  // A WAF / bot challenge in front of everything.
  blocked = await serve((req, res) => {
    res.writeHead(403, { 'content-type': 'text/html' });
    res.end(html('<title>Just a moment...</title>', '<h1>Checking your browser</h1>'));
  });
});
after(() => { for (const s of servers) s.close(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test('screenshots finish when a lazy image sits in a hidden container', { timeout: 120_000 }, async () => {
  const start = Date.now();
  const files = await capture(site, ['/lazy'], join(tmp, 'shots'));
  assert.equal(files.length, 2);
  assert.ok(Date.now() - start < 60_000, `took ${Date.now() - start}ms`);
});

test('a page that never goes network-idle is measured, not turned into a false "canonical differs"', { timeout: 180_000 }, async () => {
  const r = await runChecks(polling, { only: ['geo.js-off-content', 'seo.canonical'] });
  assert.equal(r.checks['geo.js-off-content'].state, 'pass', JSON.stringify(r.checks['geo.js-off-content']));
  assert.equal(r.checks['seo.canonical'].state, 'pass');
});

test('a site that answers 403 to everything passes nothing: every check is inconclusive and the CLI fails loudly', { timeout: 180_000 }, async () => {
  const r = await runChecks(blocked);
  assert.deepEqual(r.pages, []);
  assert.match(r.error, /homepage answered HTTP 403/);
  const passing = Object.keys(r.checks).filter(id => r.checks[id].pass);
  assert.deepEqual(passing, [], 'no check may pass after checking 0 pages');
  for (const [id, c] of Object.entries(r.checks)) {
    assert.equal(c.state, 'inconclusive', id);
    assert.ok(c.inconclusive, `${id} says why`);
  }

  // Async: the 403 server lives in this process and must keep answering while the CLI runs.
  const cli = spawn(process.execPath, [runMjs, blocked, '--out', join(tmp, 'blocked.json')]);
  let stdout = '', stderr = '';
  cli.stdout.on('data', d => { stdout += d; });
  cli.stderr.on('data', d => { stderr += d; });
  const [code] = await once(cli, 'exit');
  assert.equal(code, 2, stderr);
  assert.match(stderr, /HTTP 403/);
  assert.equal(JSON.parse(stdout).checks['seo.title'].state, 'inconclusive');
});
