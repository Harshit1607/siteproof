// SP-08: a check reports pass, fail or inconclusive ("couldn't measure"), never a pass for pages it
// couldn't look at. Fake page contexts; no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seoChecks } from '../../skills/siteproof/scripts/checks/seo.mjs';
import { geoChecks } from '../../skills/siteproof/scripts/checks/geo.mjs';
import { unmeasured } from '../../skills/siteproof/scripts/checks/lib.mjs';

const origin = 'http://localhost:3000';
const check = (id) => [...seoChecks, ...geoChecks].find(c => c.id === id);
const good = { status: 200, title: 'T', description: 'D', canonical: 'https://x.example/', og: { title: 't', description: 'd', image: 'i' }, jsonld: ['{"@context":"https://schema.org","@type":"Organization"}'], links: ['/about'], images: [], h1: ['Hi'], words: 50 };

/** pages: { path: snapshot }; jsOn: { path: snapshot } (defaults to the JS-off one); http: { path: status }. */
function ctx({ pages, jsOn = {}, http = {}, sampled = false }) {
  const path = (u) => new URL(u, origin).pathname;
  return {
    origin, sampled,
    local: (u) => { try { const x = new URL(u, origin); return x.origin === origin ? origin + x.pathname : null; } catch { return null; } },
    pages: async () => Object.keys(pages).map(p => origin + p),
    snapshot: async (u, js) => (js ? jsOn[path(u)] ?? pages[path(u)] : pages[path(u)]),
    get: async (u) => ({ status: http[path(u)] ?? 200, type: 'text/plain', text: '' }),
  };
}

test('statuses that mean "couldn\'t look" are told apart from broken pages', () => {
  for (const s of [0, 401, 403, 429, 503, 522]) assert.ok(unmeasured(s), s);
  for (const s of [200, 404, 410, 500]) assert.ok(!unmeasured(s), s);
});

test('a bot wall on every page: per-page checks are inconclusive, not passing', async () => {
  const c = ctx({ pages: { '/': { status: 403, links: [], images: [], jsonld: [], h1: [], words: 3, og: {} } } });
  for (const id of ['seo.title', 'seo.description', 'seo.canonical', 'seo.og', 'seo.jsonld', 'seo.broken-links', 'seo.img-alt', 'geo.js-off-content']) {
    const r = await check(id).run(c);
    assert.equal(r.state, 'inconclusive', id);
    assert.equal(r.pass, false, `${id} never passes unmeasured`);
    assert.match(r.inconclusive, /\/ \(HTTP 403\)/, id);
  }
});

test('one page timing out: a failure elsewhere still fails, otherwise the check is inconclusive', async () => {
  const pages = { '/': good, '/slow': { status: 0, error: 'page.goto: Timeout 45000ms exceeded.', links: [], images: [], jsonld: [], h1: [], words: 0, og: {} } };
  const ok = await check('seo.title').run(ctx({ pages }));
  assert.equal(ok.state, 'inconclusive');
  assert.match(ok.inconclusive, /\/slow \(no answer \(page\.goto: Timeout/);
  const bad = await check('seo.title').run(ctx({ pages: { ...pages, '/': { ...good, title: null } } }));
  assert.equal(bad.state, 'fail');
  assert.deepEqual(bad.failures.map(f => f.url), ['/']);
  assert.deepEqual(bad.unmeasured.map(u => u.url), ['/slow']);
});

test('no page answered 200 at all: inconclusive, not a vacuous pass', async () => {
  const r = await check('seo.title').run(ctx({ pages: { '/': { ...good, status: 404 } } }));
  assert.equal(r.state, 'inconclusive');
});

test('discovery skips a 404 page (broken links report it); Proof\'s pinned sample fails it', async () => {
  const pages = { '/': good, '/gone': { ...good, status: 404 } };
  assert.equal((await check('seo.title').run(ctx({ pages }))).state, 'pass');
  const pinned = await check('seo.title').run(ctx({ pages, sampled: true }));
  assert.equal(pinned.state, 'fail');
  assert.match(pinned.failures[0].detail, /HTTP 404 \(answered 200 on the Baseline\)/);
});

test('a JS-on render that failed is not compared: no invented "canonical differs"', async () => {
  const r = await check('geo.js-off-content').run(ctx({ pages: { '/': good }, jsOn: { '/': { status: 0, error: 'Timeout', canonical: null, jsonld: [], h1: [], words: 0 } } }));
  assert.equal(r.state, 'inconclusive');
  assert.match(r.inconclusive, /with JavaScript on: no answer/);
});

test('rate-limited link targets make broken-links inconclusive, not failing; real 404s still fail', async () => {
  const pages = { '/': { ...good, links: ['/a', '/b'] } };
  const limited = await check('seo.broken-links').run(ctx({ pages, http: { '/a': 429, '/b': 200 } }));
  assert.equal(limited.state, 'inconclusive');
  const broken = await check('seo.broken-links').run(ctx({ pages, http: { '/a': 429, '/b': 404 } }));
  assert.equal(broken.state, 'fail');
  assert.match(broken.failures[0].detail, /HTTP 404/);
});

test('site-level files behind a bot wall are inconclusive; a missing file is still a failure', async () => {
  const c = ctx({ pages: { '/': good }, http: { '/llms.txt': 403, '/robots.txt': 503, '/sitemap.xml': 429 } });
  for (const id of ['geo.llms-txt', 'geo.robots-ai', 'seo.sitemap']) assert.equal((await check(id).run(c)).state, 'inconclusive', id);
  const missing = ctx({ pages: { '/': good }, http: { '/llms.txt': 404, '/sitemap.xml': 404 } });
  assert.equal((await check('geo.llms-txt').run(missing)).state, 'fail');
  assert.equal((await check('seo.sitemap').run(missing)).state, 'fail');
  assert.equal((await check('geo.robots-ai').run(missing)).state, 'pass', 'no robots.txt allows everyone');
});
