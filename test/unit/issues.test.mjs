import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyComment, keyOf, keysOf, openIssueKeys, staleIssues, issueFor, combinedIssueFor, coveredByOthers, issueEntries, openKeysOf, mergeIssue, tickGone, checklistIssue, renderChecklist, CHECKLIST_MARK } from '../../skills/siteproof/scripts/lib/issues.mjs';

const fix = { key: 'speed:hero-image', area: 'Speed', title: 'Hero image via next/image', why: 'LCP −2.1s', impact: 5, effort: 'S', confidence: 0.9, risk: 'low', targetMetric: 'LCP', checkIds: [] };

test('key comment round-trips and survives surrounding text', () => {
  assert.equal(keyOf(`hello\n${keyComment('geo:llms-txt')}\nmore`), 'geo:llms-txt');
  assert.equal(keyOf('<!--siteproof:seo:titles-->'), 'seo:titles');
  assert.equal(keyOf('no key here'), null);
  assert.equal(keyOf('<!-- siteproof:other:x -->'), null);
  assert.deepEqual(keysOf(`first: ${keyComment('geo:llms-txt')}\nsecond: ${keyComment('speed:hero-image')}`), ['geo:llms-txt', 'speed:hero-image']);
});

test('dedup: open issues map by key; closed and foreign issues ignored; first wins', () => {
  const issues = [
    { number: 3, state: 'OPEN', body: keyComment('seo:titles') },
    { number: 4, state: 'CLOSED', body: keyComment('geo:llms-txt') },
    { number: 5, state: 'OPEN', body: 'unrelated' },
    { number: 6, state: 'OPEN', body: keyComment('seo:titles') },
  ];
  assert.deepEqual(openIssueKeys(issues), { 'seo:titles': 3 });
});
test('dedup: single issue with multiple keys maps each key to the same issue number', () => {
  const issues = [
    { number: 42, state: 'OPEN', body: `${keyComment('seo:titles')}\n${keyComment('geo:llms-txt')}` },
    { number: 43, state: 'OPEN', body: keyComment('seo:titles') },
  ];
  assert.deepEqual(openIssueKeys(issues), { 'seo:titles': 42, 'geo:llms-txt': 42 });
});

test('stale: multi-key issue is stale only when all its keys are gone', () => {
  const issues = [
    { number: 10, state: 'OPEN', body: `${keyComment('seo:titles')}\n${keyComment('geo:llms-txt')}` },
  ];
  assert.deepEqual(staleIssues(issues, ['seo:titles']).map(i => i.number), [], 'one key remains → not stale');
  assert.deepEqual(staleIssues(issues, []).map(i => i.number), [10], 'all keys gone → stale');
});

test('combinedIssueFor: produces a single issue with all deferred problems', () => {
  const items = [
    { fix, outcome: { reason: 'failed-proof', detail: 'LCP needed −400ms' } },
    { fix: { key: 'seo:sitemap', area: 'SEO', title: 'Missing sitemap', why: 'sitemap 404', impact: 4, effort: 'S', confidence: 1, risk: 'none', checkIds: ['seo.sitemap'] }, outcome: { reason: 'deferred' } },
  ];
  const combined = combinedIssueFor(items, { date: '2026-09-29' });
  assert.equal(combined.title, '[siteproof] Deferred fixes (2 problems)');
  assert.deepEqual(combined.labels, ['siteproof', 'speed', 'seo', 'failed-proof', 'deferred']);
  assert.deepEqual(keysOf(combined.body), ['speed:hero-image', 'seo:sitemap']);
  assert.match(combined.body, /### Speed: Hero image via next\/image/);
  assert.match(combined.body, /### SEO: Missing sitemap/);
});

test('stale: open issues whose key is gone from the audit', () => {
  const issues = [
    { number: 1, state: 'OPEN', body: keyComment('seo:titles') },
    { number: 2, state: 'OPEN', body: keyComment('geo:llms-txt') },
    { number: 7, state: 'CLOSED', body: keyComment('speed:fonts') },
    { number: 8, state: 'OPEN', body: 'not ours' },
  ];
  assert.deepEqual(staleIssues(issues, ['seo:titles']).map(i => i.number), [2]);
});

test('issue body carries key, labels, numbers and images', () => {
  const numbers = { before: { mobile: { lcp: 4000 }, desktop: { lcp: 1500 } }, after: { mobile: { lcp: 3900 }, desktop: { lcp: 1500 } } };
  const i = issueFor(fix, { reason: 'failed-proof', detail: 'LCP needed −400ms', numbers, images: { '/ @390': { before: 'b.png', after: 'a.png', diff: 'd.png' } } });
  assert.equal(keyOf(i.body), 'speed:hero-image');
  assert.deepEqual(i.labels, ['siteproof', 'speed', 'failed-proof']);
  assert.match(i.body, /\| mobile \| LCP \| 4000ms \| 3900ms \|/);
  assert.match(i.body, /!\[\]\(d\.png\)/);
  assert.throws(() => issueFor(fix, { reason: 'nope' }));
});

test('a dropped Fix whose checks all pass at the end is covered, not filed', () => {
  const fixes = [
    { key: 'seo:img-alt', area: 'SEO', checkIds: ['seo.img-alt'] },      // the hero Fix added the alt
    { key: 'seo:sitemap', area: 'SEO', checkIds: ['seo.sitemap'] },      // genuinely still broken
    { key: 'speed:fonts', area: 'Speed', checkIds: [] },                 // Speed has no checks: never covered
    { key: 'geo:copy', area: 'GEO', checkIds: ['geo.llms-txt'], content: true },
    { key: 'seo:og', area: 'SEO', checkIds: ['seo.og'] },                // kept: not a candidate
  ];
  const runFixes = {
    'seo:img-alt': { status: 'deferred' }, 'seo:sitemap': { status: 'failed-proof' },
    'speed:fonts': { status: 'failed-proof' }, 'geo:copy': { status: 'deferred' }, 'seo:og': { status: 'kept' },
  };
  const final = { 'seo.img-alt': { pass: true }, 'seo.sitemap': { pass: false }, 'geo.llms-txt': { pass: true }, 'seo.og': { pass: true } };
  assert.deepEqual(coveredByOthers(fixes, runFixes, final), { 'seo:img-alt': 'covered' });
  assert.deepEqual(coveredByOthers(fixes, runFixes, {}), {}, 'no final checks yet → nothing reclassified');
});

const F = (key, area, title = `Fix ${key}`) => ({ key, area, title, why: 'w', impact: 3, effort: 'S', confidence: 1, risk: 'low', checkIds: area === 'Speed' ? [] : ['c'] });
const item = (key, area, reason = 'deferred', extra = {}) => ({ fix: F(key, area), outcome: { reason, ...extra } });

test('checklist: every problem is a box carrying its key; ticked ones are no longer open', () => {
  const { body } = combinedIssueFor([item('seo:title', 'SEO'), item('geo:llms-txt', 'GEO')]);
  assert.ok(body.startsWith(CHECKLIST_MARK));
  assert.match(body, /^- \[ \] \*\*SEO\*\* · Fix seo:title · `seo:title` <!-- siteproof:seo:title -->$/m);
  const t = tickGone(body, ['geo:llms-txt'], { date: '2026-10-01' });
  assert.deepEqual(t.ticked, ['seo:title']);
  assert.match(t.body, /^- \[x\] .*`seo:title`.* no longer found by the siteproof audit of 2026-10-01$/m);
  assert.deepEqual(keysOf(t.body), ['seo:title', 'geo:llms-txt'], 'ticked keys stay in the body');
  assert.deepEqual(openKeysOf(t.body), ['geo:llms-txt']);
  assert.match(t.title, /\(1 problem\)/);
  assert.deepEqual(openIssueKeys([{ number: 5, body: t.body }]), { 'geo:llms-txt': 5 });
  assert.deepEqual(staleIssues([{ number: 5, body: t.body }], ['geo:llms-txt']), []);
  assert.deepEqual(staleIssues([{ number: 5, body: t.body }], []).map(i => i.number), [5]);
  assert.equal(tickGone(t.body, ['geo:llms-txt']).body, t.body, 'nothing to tick: body untouched');
});

test('merge keeps every tracked problem, adds new ones and unticks a problem that came back', () => {
  let body = combinedIssueFor([item('seo:title', 'SEO'), item('seo:og', 'SEO')], { date: '2026-09-22' }).body;
  body = tickGone(body, ['seo:og']).body; // seo:title gone
  const m = mergeIssue(body, [item('speed:fonts', 'Speed', 'failed-proof', { detail: 'LCP needed −400ms' }), item('seo:title', 'SEO')], { date: '2026-09-29' });
  assert.deepEqual(m.added, ['speed:fonts']);
  assert.deepEqual(m.updated, ['seo:title']);
  assert.deepEqual(issueEntries(m.body).map(e => [e.key, e.done]), [['seo:title', false], ['seo:og', false], ['speed:fonts', false]]);
  assert.match(m.body, /\*\*Result:\*\* LCP needed −400ms/);
  assert.match(m.body, /### SEO: Fix seo:og/, 'details of problems not in this run are kept');
  assert.deepEqual(m.labels, ['siteproof', 'speed', 'seo', 'failed-proof', 'deferred']);
});

test('bodies filed before the checklist are read as all-open and converted on the next write', () => {
  const legacy = `The following 2 problems were deferred:\n\n${keyComment('seo:title')}\n\n### SEO: Titles\n\n**Why:** w\n\n---\n\n${keyComment('geo:llms-txt')}\n\n### GEO: llms.txt\n\n**Why:** w\n\n_Filed by siteproof. Run the siteproof audit again._`;
  assert.deepEqual(issueEntries(legacy).map(e => [e.key, e.done, e.label]), [['seo:title', false, '**SEO** · Titles · `seo:title`'], ['geo:llms-txt', false, '**GEO** · llms.txt · `geo:llms-txt`']]);
  const t = tickGone(legacy, ['geo:llms-txt']);
  assert.deepEqual(t.ticked, ['seo:title']);
  assert.match(t.body, /### GEO: llms\.txt/);
  assert.equal((t.body.match(/_Filed by siteproof/g) ?? []).length, 1, 'old footer not carried into a section');
  const single = issueFor(fix, { reason: 'failed-proof' }).body; // one issue per Fix, from even earlier
  assert.deepEqual(issueEntries(single).map(e => [e.key, e.label]), [['speed:hero-image', '**Speed** · Hero image via next/image · `speed:hero-image`']]);
});

test('the checklist issue to update: the open one tracking these keys, else the oldest open one', () => {
  const list = (number, keys, extra = {}) => ({ number, state: 'OPEN', title: `[siteproof] Deferred fixes (${keys.length} problems)`, body: combinedIssueFor(keys.map(k => item(k, 'SEO'))).body, ...extra });
  const issues = [list(9, ['seo:og']), list(4, ['seo:title']), list(2, ['seo:x'], { state: 'CLOSED' }), { number: 1, state: 'OPEN', title: 'per-Fix', body: keyComment('seo:og') }];
  assert.equal(checklistIssue(issues, ['seo:og']).number, 9);
  assert.equal(checklistIssue(issues, ['seo:new']).number, 4);
  assert.equal(checklistIssue([issues[3]], ['seo:og']), null, 'a per-Fix issue is not the checklist');
});

test('a checklist that outgrows GitHub\'s body limit sheds build logs first, never boxes', () => {
  const big = Array.from({ length: 12 }, (_, i) => item(`speed:fix-${i}`, 'Speed', 'broke-build', { log: 'x'.repeat(6000) }));
  const { body } = combinedIssueFor(big);
  assert.ok(body.length <= 60000, String(body.length));
  assert.equal(openKeysOf(body).length, 12);
  assert.match(body, /build log trimmed/);
  const small = renderChecklist(issueEntries(body), 3000).body;
  assert.ok(small.length <= 3000 + 1500, String(small.length));
  assert.equal(openKeysOf(small).length, 12);
});
