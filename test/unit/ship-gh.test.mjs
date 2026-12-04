// ship.mjs against a fake `gh`: Plan rows matched to open issues, the single deferred-fix issue kept as a
// living checklist (body rewritten on every run, boxes ticked when an audit no longer finds a problem,
// closed only when every box is ticked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyComment, issueEntries, openKeysOf } from '../../skills/siteproof/scripts/lib/issues.mjs';

const S = fileURLToPath(new URL('../../skills/siteproof/scripts/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'siteproof-gh-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const state = join(dir, 'gh-state.json');
const fakeGh = join(dir, 'fake-gh.mjs');

writeFileSync(fakeGh, `
import { readFileSync, writeFileSync } from 'node:fs';
const f = ${JSON.stringify(state)};
const s = JSON.parse(readFileSync(f, 'utf8'));
const a = process.argv.slice(2);
const opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
const all = (k) => a.filter((x, i) => a[i - 1] === k);
s.calls.push(a.slice(0, 2).join(' '));
const issue = () => s.issues.find(i => i.number === Number(a[2]));
if (a[0] === 'issue' && a[1] === 'list') {
  const want = opt('--state').toUpperCase();
  process.stdout.write(JSON.stringify(s.issues.filter(i => want === 'ALL' || i.state === want)));
} else if (a[0] === 'issue' && a[1] === 'create') {
  const n = 100 + s.issues.length;
  s.issues.push({ number: n, state: 'OPEN', title: opt('--title'), body: readFileSync(opt('--body-file'), 'utf8'), labels: all('--label') });
  process.stdout.write('https://github.com/o/r/issues/' + n + '\\n');
} else if (a[0] === 'issue' && a[1] === 'edit') {
  const i = issue();
  if (opt('--body-file')) i.body = readFileSync(opt('--body-file'), 'utf8');
  if (opt('--body') !== undefined) i.body = opt('--body');
  if (opt('--title')) i.title = opt('--title');
  for (const l of all('--add-label').flatMap(x => x.split(','))) if (!i.labels.includes(l)) i.labels.push(l);
} else if (a[0] === 'issue' && a[1] === 'comment') {
  s.comments.push({ number: Number(a[2]), body: opt('--body') });
} else if (a[0] === 'issue' && a[1] === 'close') {
  issue().state = 'CLOSED';
}
writeFileSync(f, JSON.stringify(s));
`);

const project = join(dir, 'site');
mkdirSync(join(project, 'siteproof', 'audit'), { recursive: true });
spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: project });
const env = { ...process.env, SITEPROOF_FORCE_GH: '1', SITEPROOF_GH_BIN: fakeGh };
const ship = (...args) => {
  const r = spawnSync(process.execPath, [join(S, 'ship.mjs'), ...args], { cwd: project, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const fix = (key, area, extra = {}) => ({ key, area, title: `Fix ${key}`, why: 'w', impact: 3, effort: 'S', confidence: 1, risk: 'low', findingIds: ['f'], checkIds: area === 'Speed' ? [] : ['c'], ...(area === 'Speed' ? { targetMetric: 'LCP' } : {}), ...extra });
const gh = () => JSON.parse(readFileSync(state, 'utf8'));
const put = (f, data) => writeFileSync(join(project, 'siteproof', f), typeof data === 'string' ? data : JSON.stringify(data));
const planFor = (ticked, unticked) => [...ticked.map(k => `- [x] 1. **X** Fix ${k} — _w_ · \`${k}\``), ...unticked.map(k => `- [ ] 2. **X** Fix ${k} — _w_ · \`${k}\``)].join('\n') + '\n';
const area = (k) => ({ seo: 'SEO', geo: 'GEO', speed: 'Speed' })[k.split(':')[0]];

test('sync marks matching rows and closes issues whose problems are all gone', () => {
  writeFileSync(state, JSON.stringify({ calls: [], comments: [], issues: [
    { number: 7, state: 'OPEN', title: 'old titles', body: `${keyComment('seo:title')}\nold`, labels: ['siteproof'] },
    { number: 8, state: 'OPEN', title: 'gone', body: `${keyComment('geo:llms-txt')}\nfixed since`, labels: ['siteproof'] },
    { number: 9, state: 'OPEN', title: 'not ours', body: 'no key', labels: ['siteproof'] },
  ] }));
  put('fixes.json', [fix('seo:title', 'SEO'), fix('speed:hero-image', 'Speed'), fix('geo:answer-first', 'GEO', { content: true, checkIds: [] })]);

  const sync = ship('sync');
  assert.deepEqual(sync.matched, { 'seo:title': 7 });
  assert.deepEqual(sync.closedStale, [8]);
  const marked = JSON.parse(readFileSync(join(project, 'siteproof', 'fixes.json'), 'utf8'));
  assert.equal(marked.find(f => f.key === 'seo:title').issue, 7);
  const s = gh();
  assert.equal(s.issues.find(i => i.number === 8).state, 'CLOSED');
  assert.equal(s.issues.find(i => i.number === 7).state, 'OPEN');
  assert.equal(s.issues.find(i => i.number === 9).state, 'OPEN', 'foreign issues untouched');
  assert.match(s.comments.find(c => c.number === 8).body, /no longer finds/);
});

test('creates exactly one issue, a checklist of every deferred problem, when none existed', () => {
  writeFileSync(state, JSON.stringify({ calls: [], comments: [], issues: [] }));
  put('fixes.json', [fix('speed:hero-image', 'Speed'), fix('geo:answer-first', 'GEO', { content: true, checkIds: [] }), fix('seo:sitemap', 'SEO')]);
  put('plan.md', planFor(['speed:hero-image'], ['seo:sitemap']));
  put('run.json', { date: '2026-09-22', fixes: { 'speed:hero-image': { key: 'speed:hero-image', status: 'failed-proof', detail: 'LCP needed −400ms' } } });

  const res = ship('issues');
  const s = gh();
  assert.equal(s.issues.length, 1, 'exactly one issue for all problems');
  const [one] = s.issues;
  assert.equal(one.number, 100);
  assert.deepEqual(res.filed, { 'speed:hero-image': 100, 'geo:answer-first': 100, 'seo:sitemap': 100 });
  assert.deepEqual(openKeysOf(one.body).sort(), ['geo:answer-first', 'seo:sitemap', 'speed:hero-image']);
  assert.match(one.body, /^- \[ \] .*`seo:sitemap`/m);
  assert.match(one.title, /\[siteproof\] Deferred fixes \(3 problems\)/);
  assert.deepEqual(one.labels, ['siteproof', 'speed', 'geo', 'seo', 'failed-proof', 'content', 'deferred']);
});

// The report's scenario: run 1 files #100 with three keys; run 2 picks only one of them and defers a new
// key; later audits find problems gone one at a time. Nothing tracked may be lost along the way.
test('the deferred issue stays the full backlog: new keys go in the body, boxes are ticked one by one, it closes only when all are done', () => {
  writeFileSync(state, JSON.stringify({ calls: [], comments: [], issues: [] }));
  const keys1 = ['seo:title', 'geo:llms-txt', 'seo:og'];
  put('fixes.json', keys1.map(k => fix(k, area(k))));
  put('plan.md', planFor([], keys1));
  put('run.json', { date: '2026-09-22', fixes: {} });
  assert.deepEqual(ship('issues').filed, { 'seo:title': 100, 'geo:llms-txt': 100, 'seo:og': 100 });

  // Audit 2 finds the same three problems plus a new one.
  const keys2 = [...keys1, 'speed:fonts'];
  put('fixes.json', keys2.map(k => fix(k, area(k))));
  assert.deepEqual(ship('sync').matched, { 'seo:title': 100, 'geo:llms-txt': 100, 'seo:og': 100 });

  // Fix run 2: only seo:title is picked (and kept); speed:fonts is deferred for the first time.
  put('plan.md', planFor(['seo:title'], ['geo:llms-txt', 'seo:og', 'speed:fonts']));
  put('run.json', { date: '2026-09-29', fixes: { 'seo:title': { key: 'seo:title', status: 'kept' } } });
  const run2 = ship('issues');
  assert.deepEqual(run2.filed, { 'geo:llms-txt': 100, 'seo:og': 100, 'speed:fonts': 100 });
  let s = gh();
  assert.equal(s.issues.length, 1, 'no second issue');
  let body = s.issues[0].body;
  assert.deepEqual(openKeysOf(body).sort(), ['geo:llms-txt', 'seo:og', 'seo:title', 'speed:fonts'],
    'the new key is in the body (not only a comment), and the picked key stays open until an audit confirms it');
  assert.ok(s.calls.includes('issue edit'), 'the body was rewritten');
  assert.match(s.issues[0].title, /\(4 problems\)/);
  assert.ok(s.issues[0].labels.includes('speed'), 'labels follow the new problems');

  // Audit 3 (after the PR merged): seo:title is gone, the rest remain. Tick it; keep the issue open.
  put('fixes.json', ['geo:llms-txt', 'seo:og', 'speed:fonts'].map(k => fix(k, area(k))));
  let sync = ship('sync');
  assert.deepEqual(sync.closedStale, []);
  assert.deepEqual(sync.ticked, { 100: ['seo:title'] });
  s = gh();
  body = s.issues[0].body;
  assert.equal(s.issues[0].state, 'OPEN');
  assert.deepEqual(issueEntries(body).filter(e => e.done).map(e => e.key), ['seo:title']);
  assert.match(s.issues[0].title, /\(3 problems\)/);

  // Audit 4: only speed:fonts is left. The issue must not close while it is still tracked.
  put('fixes.json', [fix('speed:fonts', 'Speed')]);
  sync = ship('sync');
  assert.deepEqual(sync.closedStale, []);
  assert.deepEqual(openKeysOf(gh().issues[0].body), ['speed:fonts']);
  assert.equal(gh().issues[0].state, 'OPEN');

  // Audit 5: everything is gone. Now it closes.
  put('fixes.json', []);
  sync = ship('sync');
  assert.deepEqual(sync.closedStale, [100]);
  s = gh();
  assert.equal(s.issues[0].state, 'CLOSED');
  assert.deepEqual(openKeysOf(s.issues[0].body), []);
});

// SP-08: an audit that couldn't measure a check says nothing about the problems it tracks.
test('sync ticks and closes nothing while any audit check is inconclusive', (t) => {
  writeFileSync(state, JSON.stringify({ calls: [], comments: [], issues: [] }));
  const keys = ['seo:sitemap', 'geo:robots-ai'];
  put('fixes.json', keys.map(k => fix(k, area(k))));
  put('plan.md', planFor([], keys));
  put('run.json', { date: '2026-09-22', fixes: {} });
  ship('issues');

  // Next audit: /sitemap.xml answers 429 and /robots.txt 503, so no Finding and no fixes.json row.
  t.after(() => rmSync(join(project, 'siteproof', 'audit', 'checks.json'), { force: true }));
  put('audit/checks.json', { checks: {
    'seo.sitemap': { state: 'inconclusive', pass: false, failures: [], inconclusive: '/sitemap.xml HTTP 429' },
    'geo.robots-ai': { state: 'inconclusive', pass: false, failures: [], inconclusive: '/robots.txt HTTP 503' },
    'seo.title': { state: 'pass', pass: true, failures: [] },
  } });
  put('fixes.json', []);
  const sync = ship('sync');
  assert.deepEqual(sync.ticked, {});
  assert.deepEqual(sync.closedStale, []);
  assert.deepEqual(sync.tickingSkipped, { inconclusive: ['seo.sitemap', 'geo.robots-ai'] });
  let s = gh();
  assert.equal(s.issues[0].state, 'OPEN');
  assert.deepEqual(openKeysOf(s.issues[0].body).sort(), ['geo:robots-ai', 'seo:sitemap']);
  const note = s.comments.find(c => c.number === 100).body;
  assert.match(note, /seo\.sitemap/);
  assert.match(note, /geo\.robots-ai/);

  // Once the audit measures everything, the same sync ticks and closes as before.
  put('audit/checks.json', { checks: { 'seo.sitemap': { state: 'pass', pass: true, failures: [] }, 'geo.robots-ai': { state: 'pass', pass: true, failures: [] } } });
  const again = ship('sync');
  assert.deepEqual(again.closedStale, [100]);
  assert.equal(again.tickingSkipped, undefined);
  s = gh();
  assert.equal(s.issues[0].state, 'CLOSED');
  assert.deepEqual(openKeysOf(s.issues[0].body), []);
});

test('issues reuses the open deferred-fix issue even when none of this run\'s keys are in it yet', () => {
  writeFileSync(state, JSON.stringify({ calls: [], comments: [], issues: [] }));
  put('fixes.json', [fix('seo:og', 'SEO')]);
  put('plan.md', planFor([], ['seo:og']));
  put('run.json', { date: '2026-09-22', fixes: {} });
  ship('issues');
  put('fixes.json', [fix('speed:fonts', 'Speed')]);
  put('plan.md', planFor([], ['speed:fonts']));
  assert.deepEqual(ship('issues').filed, { 'speed:fonts': 100 });
  const s = gh();
  assert.equal(s.issues.length, 1);
  assert.deepEqual(openKeysOf(s.issues[0].body).sort(), ['seo:og', 'speed:fonts']);
});
