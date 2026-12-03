// `proof.mjs undo` records why a Fix left the run. A reason outside the known set (an agent's typo such as
// `failed_proof`) or an unknown key used to be recorded as is, and the Fix then appeared in neither the
// deferred-fixes issue nor the PR's Dropped list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const proof = fileURLToPath(new URL('../../skills/siteproof/scripts/proof.mjs', import.meta.url));

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'siteproof-undo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(dir, 'package.json'), '{}\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  mkdirSync(join(dir, 'siteproof'));
  writeFileSync(join(dir, 'siteproof', '.gitignore'), '*\n');
  writeFileSync(join(dir, 'siteproof', 'run.json'), JSON.stringify({ base: git('rev-parse', 'HEAD'), fixes: {} }));
  writeFileSync(join(dir, 'siteproof', 'fixes.json'), JSON.stringify([{ key: 'seo:title', area: 'SEO', checkIds: ['seo.title'] }]));
  const undo = (...a) => spawnSync(process.execPath, [proof, 'undo', ...a], { cwd: dir, encoding: 'utf8' });
  const fixes = () => JSON.parse(readFileSync(join(dir, 'siteproof', 'run.json'), 'utf8')).fixes;
  return { undo, fixes };
}

test('undo rejects an unknown reason and records nothing', (t) => {
  const { undo, fixes } = project(t);
  const r = undo('seo:title', '--reason', 'failed_proof');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--reason must be one of: .*failed-proof/);
  assert.deepEqual(fixes(), {});
});

test('undo rejects an unknown Fix key', (t) => {
  const { undo, fixes } = project(t);
  const r = undo('seo:titel', '--reason', 'failed-proof');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown Fix seo:titel/);
  assert.deepEqual(fixes(), {});
});

test('undo records a known reason, cannot-apply included', (t) => {
  const { undo, fixes } = project(t);
  const r = undo('seo:title', '--reason', 'cannot-apply', '--detail', 'titles come from a CMS');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fixes()['seo:title'].status, 'cannot-apply');
  assert.equal(fixes()['seo:title'].detail, 'titles come from a CMS');
});
