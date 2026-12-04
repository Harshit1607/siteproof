// SP-05: `proof.mjs build` judges every file the Fix committed, not only HEAD's diff, and refuses
// files the Fix had no reason to add (Chrome profiles, build output, files siteproof's own steps created).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const proof = fileURLToPath(new URL('../../skills/siteproof/scripts/proof.mjs', import.meta.url));

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'siteproof-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  put('package.json', JSON.stringify({ scripts: { build: 'node -e "process.exit(0)"' } }));
  put('tsconfig.json', '{ "compilerOptions": { "strict": true } }\n');
  put('.gitignore', 'siteproof/\n.next/\n');
  put('app/page.tsx', 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  put('siteproof/run.json', JSON.stringify({ base, lastHead: base, fixes: {} }));
  put('siteproof/fixes.json', JSON.stringify([
    { key: 'geo:robots-ai', area: 'GEO', checkIds: ['geo.robots-ai'] },
    { key: 'seo:title', area: 'SEO', checkIds: ['seo.title'] },
  ]));
  const build = (key) => {
    const r = spawnSync(process.execPath, [proof, 'build', key], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
  };
  const commit = (key, ...files) => { git('add', '--', ...files); git('commit', '-q', '-m', `siteproof: ${key}`, '-m', `Siteproof-Fix: ${key}`); };
  const run = () => JSON.parse(readFileSync(join(dir, 'siteproof', 'run.json'), 'utf8'));
  return { dir, git, put, build, commit, run };
}

// chrome-launcher under WSL: a Linux process creating a directory whose name contains backslashes. POSIX only.
test('a Chrome profile swept into the Fix commit fails the rules step (the 172-file commit)', { skip: process.platform === 'win32' && 'backslashes are separators on Windows' }, (t) => {
  const p = project(t);
  p.put('public/robots.txt', 'User-agent: *\nAllow: /\n');
  // What chrome-launcher leaves in the project root on WSL: a directory literally named like a Windows path.
  p.put('C:\\Users\\dev\\AppData\\Local\\lighthouse.78366149/Default/Cache/data_0', 'x');
  p.put('C:\\Users\\dev\\AppData\\Local\\lighthouse.78366149/Default/History', 'x');
  p.git('add', '-A'); // the old fixer brief's staging
  p.git('commit', '-q', '-m', 'siteproof(geo): robots', '-m', 'Siteproof-Fix: geo:robots-ai');
  const bad = p.build('geo:robots-ai');
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.equal(bad.json.step, 'rules');
  assert.match(bad.json.tail, /lighthouse\.78366149/);
  assert.doesNotMatch(bad.json.tail, /robots\.txt:/, 'the intended file is fine');

  // Repair: drop the junk from the commit, keep the Fix.
  p.git('rm', '-r', '-q', '--cached', '--', 'C:\\Users\\dev\\AppData\\Local\\lighthouse.78366149');
  p.git('commit', '-q', '--amend', '--no-edit');
  const good = p.build('geo:robots-ai');
  assert.equal(good.code, 0, good.out + good.err);
  assert.deepEqual(good.json.steps, ['rules', 'build']);
  assert.equal(p.run().lastHead, p.git('rev-parse', 'HEAD'), 'the next Fix is judged from here');
});

test('build output, editor files and force-added ignored files are not part of a Fix', (t) => {
  const p = project(t);
  p.put('app/layout.tsx', 'export const metadata = { title: "x" };\n');
  p.put('.wrangler/state/v3/cache.sqlite', 'x');
  p.put('app/.layout.tsx.swp', 'x');
  p.put('.next/server/app.js', 'x');
  p.git('add', '--', 'app/layout.tsx', '.wrangler', 'app/.layout.tsx.swp');
  p.git('add', '-f', '--', '.next/server/app.js');
  p.git('commit', '-q', '-m', 'siteproof(seo): titles', '-m', 'Siteproof-Fix: seo:title');
  const bad = p.build('seo:title');
  assert.equal(bad.code, 1, bad.out + bad.err);
  for (const f of ['.wrangler/state/v3/cache.sqlite', 'app/.layout.tsx.swp', '.next/server/app.js']) assert.ok(bad.json.tail.includes(f), f);
  assert.doesNotMatch(bad.json.tail, /app\/layout\.tsx:/);
});

test('files that appeared during siteproof\'s own steps are refused even when they look harmless', (t) => {
  const p = project(t);
  const r = p.run();
  p.put('siteproof/run.json', JSON.stringify({ ...r, generated: ['lh-report/'] }));
  p.put('public/robots.txt', 'User-agent: *\nAllow: /\n');
  p.put('lh-report/index.html', '<html></html>');
  p.commit('geo:robots-ai', 'public/robots.txt', 'lh-report/index.html');
  const bad = p.build('geo:robots-ai');
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.match(bad.json.tail, /lh-report\/index\.html/);
});

test('a Fix spread over two commits is refused, so an earlier commit can\'t slip a config change past the rules', (t) => {
  const p = project(t);
  p.put('tsconfig.json', '{ "compilerOptions": { "strict": false } }\n');
  p.git('commit', '-qam', 'loosen'); // no trailer, never looked at by a HEAD-only check
  p.put('app/page.tsx', 'export const a = 2;\n');
  p.commit('seo:title', 'app/page.tsx');
  const bad = p.build('seo:title');
  assert.equal(bad.code, 3, bad.out + bad.err);
  assert.match(bad.err, /2 commits/);
  assert.match(bad.err, /exactly one commit/);

  // The fixer squashes its own commits into one; the rules now see the config change.
  p.git('reset', '--soft', p.run().lastHead);
  p.git('commit', '-q', '-m', 'siteproof(seo): titles', '-m', 'Siteproof-Fix: seo:title');
  const rules = p.build('seo:title');
  assert.equal(rules.code, 1, rules.out + rules.err);
  assert.equal(rules.json.step, 'rules');
  assert.match(rules.json.tail, /tsconfig\.json/);
});

test('undo removes everything the current Fix attempt committed, and the next Fix starts from there', (t) => {
  const p = project(t);
  const base = p.git('rev-parse', 'HEAD');
  p.put('app/page.tsx', 'export const a = 2;\n');
  p.git('commit', '-qam', 'wip, no trailer');
  p.put('app/page.tsx', 'export const a = 3;\n');
  p.commit('seo:title', 'app/page.tsx');
  assert.equal(p.build('seo:title').code, 3);
  const r = spawnSync(process.execPath, [proof, 'undo', 'seo:title', '--reason', 'broke-build'], { cwd: p.dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.git('rev-parse', 'HEAD'), base, 'both commits of the attempt are gone');
  assert.equal(p.run().lastHead, base);
  assert.equal(p.run().fixes['seo:title'].status, 'broke-build');
});

// An undone attempt must not leave its files behind for the next Fix's build to refuse.
for (const [name, attempt] of [
  ['the fixer never committed', (p) => { p.put('app/page.tsx', 'export const a = 2;\n'); p.put('lib/urls.ts', 'export const u = 1;\n'); }],
  ['the fixer committed but left a new file untracked', (p) => {
    p.put('app/sitemap.ts', 'export default () => [];\n');
    p.commit('seo:title', 'app/sitemap.ts');
    p.put('lib/urls.ts', 'export const u = 1;\n');
  }],
]) {
  test(`undoing an attempt clears its leftovers (${name}), so the next Fix builds`, (t) => {
    const p = project(t);
    const base = p.git('rev-parse', 'HEAD');
    p.put('.next/cache/x', 'build output stays');
    attempt(p);
    assert.equal(p.build('seo:title').code, 3);
    const r = spawnSync(process.execPath, [proof, 'undo', 'seo:title', '--reason', 'broke-build'], { cwd: p.dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.git('rev-parse', 'HEAD'), base);
    assert.equal(p.git('status', '--porcelain'), '', 'nothing of the attempt is left');
    assert.ok(existsSync(join(p.dir, '.next/cache/x')), 'ignored build output untouched');
    assert.ok(existsSync(join(p.dir, 'siteproof/run.json')), 'siteproof/ untouched');

    p.put('public/robots.txt', 'User-agent: *\nAllow: /\n');
    p.commit('geo:robots-ai', 'public/robots.txt');
    const next = p.build('geo:robots-ai');
    assert.equal(next.code, 0, next.out + next.err);
  });
}
