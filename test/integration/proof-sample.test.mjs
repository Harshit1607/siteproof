// SP-02: SEO/GEO Proof must judge the same pages before and after a Fix. A sitemap Fix makes the page
// discovery find /blog/post (no canonical) for the first time; if Proof re-discovered pages, that page's
// missing canonical would count as a regression and the correct sitemap Fix would be undone. And a Fix
// that breaks one of the Baseline's pages must still be caught.
// Runs the real scripts against a tiny static project (no Next.js): about 40s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { miniProject, page, fix, planAndPreflight } from './mini-site.mjs';

const prod = 'https://mini.example';

test('Proof checks the Baseline\'s pages: a correct sitemap Fix is kept, a Fix that breaks a sampled page is undone', { timeout: 300_000 }, async (t) => {
  const p = await miniProject({
    'public/index.html': page({ title: 'Mini Co', canonical: `${prod}/`, links: ['/about'] }),
    'public/about.html': page({ title: 'About Mini Co', canonical: `${prod}/about`, links: ['/'] }),
    'public/blog/post.html': page({ title: 'A post', links: ['/'] }), // no canonical; only a sitemap links here
  }, { t });
  planAndPreflight(p, [
    fix('seo:sitemap', 'SEO', { title: 'Add a sitemap', checkIds: ['seo.sitemap'] }),
    fix('geo:llms-txt', 'GEO', { title: 'Add llms.txt', checkIds: ['geo.llms-txt'] }),
  ]);

  const base = JSON.parse(p.nodeOk('proof.mjs', 'baseline').out);
  assert.deepEqual(base.pages, ['/', '/about']);
  assert.ok(base.failingChecks.includes('seo.sitemap'));
  assert.ok(!base.failingChecks.includes('seo.canonical'), 'every Baseline page has a canonical');
  assert.deepEqual(base.inconclusiveChecks, {});

  // Fix 1 (correct): a sitemap that also lists /blog/post, which the Baseline never saw.
  p.put('public/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${['/', '/blog/post'].map(u => `  <url><loc>${prod}${u}</loc></url>`).join('\n')}
</urlset>
`);
  p.git('add', '--', 'public/sitemap.xml');
  p.git('commit', '-q', '-m', 'siteproof(seo): Add a sitemap', '-m', 'Siteproof-Fix: seo:sitemap');
  p.nodeOk('proof.mjs', 'build', 'seo:sitemap');

  // Fix 2 (proves its own check, but deletes a page the Baseline sampled).
  p.put('public/llms.txt', ['# Mini Co', '', '> Mini Co is a small test site for siteproof.', '', 'Mini Co builds small, fast pages.', '',
    '## Pages', '', `- [Home](${prod}/): start here`, `- [A post](${prod}/blog/post): the one post`, '', '## Also', '',
    `- [Home again](${prod}/): the same`, `- [Post again](${prod}/blog/post): the same post`, ''].join('\n'));
  p.git('add', '--', 'public/llms.txt');
  p.git('rm', '-q', '--', 'public/about.html');
  p.git('commit', '-q', '-m', 'siteproof(geo): Add llms.txt', '-m', 'Siteproof-Fix: geo:llms-txt');
  p.nodeOk('proof.mjs', 'build', 'geo:llms-txt');

  const checks = p.nodeOk('proof.mjs', 'checks');
  const run = JSON.parse(readFileSync(join(p.dir, 'siteproof', 'run.json'), 'utf8'));
  assert.equal(run.fixes['seo:sitemap'].status, 'kept', `${run.fixes['seo:sitemap'].detail ?? ''}\n${checks.err}`);
  assert.equal(run.fixes['geo:llms-txt'].status, 'failed-proof', checks.err);
  assert.match(run.fixes['geo:llms-txt'].detail, /made passing checks fail: .*`seo\.title`/);
  assert.match(checks.err, /bisecting 2 commits/);
  assert.doesNotMatch(run.fixes['geo:llms-txt'].detail, /seo\.canonical`?$/, 'the sitemap\'s newly found page is never blamed');

  const after = JSON.parse(readFileSync(join(p.dir, 'siteproof', 'proof', 'after-checks.json'), 'utf8'));
  assert.deepEqual(after.pages, ['/', '/about'], 'Proof checked the Baseline sample');
  assert.equal(after.checks['seo.canonical'].state, 'pass');
  assert.deepEqual(after.unsampled, ['/blog/post'], 'pages found after the change are reported as information only');
  const keys = p.git('log', '--format=%(trailers:key=Siteproof-Fix,valueonly)', `${run.base}..HEAD`).split('\n').filter(Boolean);
  assert.deepEqual(keys, ['seo:sitemap'], 'the branch holds exactly the kept Fix');
  assert.equal(run.lastHead, p.git('rev-parse', 'HEAD'));
});
