// siteproof's working folder and the skill's node_modules link must never dirty the project's tree,
// or `git.mjs preflight` refuses to start the fix ("You have uncommitted changes"). Covers the layouts
// where it used to: a linked worktree, a Next app in a monorepo subfolder, and a project-scoped install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDeps } from '../../skills/siteproof/scripts/setup.mjs';

const SKILL = fileURLToPath(new URL('../../skills/siteproof/', import.meta.url));
const script = (name) => join(SKILL, 'scripts', name);

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '' };
}
function git(cwd, ...args) {
  const r = sh('git', args, cwd);
  assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.out}`);
  return r.stdout.trim();
}
const status = (cwd) => git(cwd, 'status', '--porcelain', '--untracked-files=all');

// A repository with one commit on main. `files` maps paths to contents.
function repo(t, files = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siteproof-wd-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  git(root, 'config', 'core.autocrlf', 'false');
  for (const [f, s] of Object.entries({ 'package.json': '{}\n', ...files })) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), s);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  return { dir, root };
}

// What the audit does in `cwd`, then the fix's preflight. Returns the preflight result.
function auditThenPreflight(cwd) {
  const init = sh(process.execPath, [script('plan.mjs'), 'init'], cwd);
  assert.equal(init.code, 0, init.out);
  writeFileSync(join(cwd, 'siteproof', 'plan.md'), '# siteproof Plan\n');
  writeFileSync(join(cwd, 'siteproof', 'audit', 'meta.json'), '{"url":"https://example.com"}\n');
  return sh(process.execPath, [script('git.mjs'), 'preflight'], cwd);
}

test('plain repo: the working folder ignores itself and the fix starts', (t) => {
  const { root } = repo(t);
  const r = auditThenPreflight(root);
  assert.equal(r.code, 0, r.out);
  assert.match(git(root, 'branch', '--show-current'), /^siteproof\//);
  assert.equal(status(root), '');
});

test('linked worktree: the fix starts, branching from main without checking it out', (t) => {
  const { dir, root } = repo(t);
  const wt = join(dir, 'wt');
  git(root, 'worktree', 'add', '-q', '-b', 'work', wt);
  const r = auditThenPreflight(wt);
  assert.doesNotMatch(r.out, /uncommitted changes/);
  assert.equal(r.code, 0, r.out);
  assert.match(git(wt, 'branch', '--show-current'), /^siteproof\//);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'main'));
  assert.match(JSON.parse(r.stdout).warnings.join('\n'), /checked out in/);
  assert.equal(status(wt), '');
  assert.equal(git(root, 'branch', '--show-current'), 'main', 'the primary checkout is left alone');
});

test('linked worktree with a remote: branches from the remote tip', (t) => {
  const { dir, root } = repo(t);
  const origin = join(dir, 'origin.git');
  git(dir, 'clone', '-q', '--bare', root, origin);
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'fetch', '-q', 'origin');
  git(root, 'remote', 'set-head', 'origin', 'main');
  // Someone else pushed to main since this clone last pulled.
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  git(other, '-c', 'user.email=o@example.com', '-c', 'user.name=o', 'commit', '-q', '--allow-empty', '-m', 'upstream');
  git(other, 'push', '-q', 'origin', 'main');
  const wt = join(dir, 'wt');
  git(root, 'worktree', 'add', '-q', '-b', 'work', wt);
  const r = auditThenPreflight(wt);
  assert.equal(r.code, 0, r.out);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), git(other, 'rev-parse', 'HEAD'));
  assert.equal(status(wt), '');
});

test('monorepo: the Next app in a subfolder', (t) => {
  const { root } = repo(t, { 'apps/web/package.json': '{"scripts":{"build":"next build"}}\n', 'packages/ui/index.js': '' });
  const web = join(root, 'apps', 'web');
  const r = auditThenPreflight(web);
  assert.equal(r.code, 0, r.out);
  assert.equal(status(root), '');
});

test('a working folder from an older siteproof (no .gitignore) is fixed up by preflight', (t) => {
  const { root } = repo(t);
  mkdirSync(join(root, 'siteproof'));
  writeFileSync(join(root, 'siteproof', 'plan.md'), '# siteproof Plan\n');
  const r = sh(process.execPath, [script('git.mjs'), 'preflight'], root);
  assert.equal(r.code, 0, r.out);
  assert.equal(status(root), '');
});

// The skill committed inside the project (`npx skills add` defaults to project scope), next to a
// create-next-app style .gitignore whose `/node_modules` only covers the root.
function projectInstall(t, { withSkillGitignore }) {
  const files = { '.gitignore': '/node_modules\n/.next/\n', '.agents/skills/siteproof/SKILL.md': '---\nname: siteproof\n---\n' };
  const { dir, root } = repo(t, files);
  const skill = join(root, '.agents', 'skills', 'siteproof');
  if (withSkillGitignore) {
    copyFileSync(join(SKILL, '.gitignore'), join(skill, '.gitignore'));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'skill gitignore');
  }
  writeFileSync(join(skill, 'package.json'), '{}');
  writeFileSync(join(skill, 'package-lock.json'), '{"v":1}');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'skill');
  const fakeNpm = (d) => mkdirSync(join(d, 'node_modules', 'lighthouse'), { recursive: true });
  ensureDeps(skill, join(dir, 'cache'), fakeNpm);
  return root;
}

test('project-scoped install: the node_modules link is ignored by the skill\'s .gitignore', (t) => {
  const root = projectInstall(t, { withSkillGitignore: true });
  assert.equal(status(root), '');
  const r = auditThenPreflight(root);
  assert.equal(r.code, 0, r.out);
});

test('project-scoped install without the skill\'s .gitignore: setup excludes the link itself', (t) => {
  const root = projectInstall(t, { withSkillGitignore: false });
  assert.equal(status(root), '');
  const r = auditThenPreflight(root);
  assert.equal(r.code, 0, r.out);
});

test('this repo ignores the setup-created link', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const r = sh('git', ['check-ignore', '-q', '--no-index', 'skills/siteproof/node_modules'], repoRoot);
  assert.equal(r.code, 0, 'skills/siteproof/node_modules is not ignored');
});
