// Project-side helpers: working folder, config, package manager, shell, git, local preview.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { onExit, alive, killTree, stopTree } from './proc.mjs';

export const DIR = 'siteproof';
export const wd = (...p) => join(process.cwd(), DIR, ...p);

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (fallback !== undefined) return fallback; throw e; }
}
export function writeJson(file, data) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// Working folder, ignored via .git/info/exclude so the audit never dirties the tree.
export function initWorkdir() {
  mkdirSync(wd('audit'), { recursive: true });
  const gitDir = git(['rev-parse', '--git-dir']);
  if (gitDir.code !== 0) return { ignored: false, note: 'not a git repo' };
  const exclude = join(gitDir.stdout.trim(), 'info', 'exclude');
  mkdirSync(join(exclude, '..'), { recursive: true });
  const cur = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!/^\/?siteproof\/?$/m.test(cur)) appendFileSync(exclude, `${cur && !cur.endsWith('\n') ? '\n' : ''}/${DIR}/\n`);
  return { ignored: true, file: exclude };
}

export function sh(cmd, { quiet = false, cwd, env } = {}) {
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout ?? '') + (r.stderr ? (r.stdout ? '\n' : '') + r.stderr : '');
  if (!quiet && r.status !== 0) process.stderr.write(out);
  return { code: r.status ?? 1, out, stdout: r.stdout ?? '' };
}

// git without a shell, so % and quotes survive on Windows. args: array of strings.
export function git(args, { cwd } = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '' };
}

export function pkg() {
  return readJson(join(process.cwd(), 'package.json'), {});
}

export function packageManager() {
  if (existsSync('pnpm-lock.yaml')) return 'pnpm';
  if (existsSync('yarn.lock')) return 'yarn';
  if (existsSync('bun.lockb') || existsSync('bun.lock')) return 'bun';
  return 'npm';
}

/**
 * siteproof.config.json in the project root (all optional):
 *   buildCommand, previewCommand, previewUrl, previewBuilds, hideSelectors[], uiThreshold, runs, pages
 */
export function config() {
  const c = readJson(join(process.cwd(), 'siteproof.config.json'), {});
  const scripts = pkg().scripts ?? {};
  const pm = packageManager();
  const run = (s) => `${pm} run ${s}`;
  const previewScript = scripts.preview ? 'preview' : 'start';
  const previewCmd = scripts[previewScript] ?? '';
  const workers = /opennext|wrangler/.test(previewCmd);
  return {
    buildCommand: c.buildCommand ?? (scripts.build ? run('build') : null),
    lintCommand: c.lintCommand ?? (scripts.lint ? run('lint') : null),
    typecheckCommand: c.typecheckCommand ?? (scripts.typecheck ? run('typecheck') : scripts['type-check'] ? run('type-check') : null),
    previewCommand: c.previewCommand ?? run(previewScript),
    previewUrl: c.previewUrl ?? (workers ? 'http://localhost:8787' : 'http://localhost:3000'),
    // Does the preview command build by itself (OpenNext: `opennextjs-cloudflare build && … preview`)?
    previewBuilds: c.previewBuilds ?? /\bbuild\b/.test(previewCmd),
    runtime: workers ? 'local Workers runtime (OpenNext + wrangler)' : 'local Next.js server',
    hideSelectors: c.hideSelectors ?? [],
    uiThreshold: c.uiThreshold ?? 0.005,
    runs: c.runs ?? 3,
    pages: c.pages ?? 15,
  };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A server that accepts the connection but never answers counts as up: something is there.
async function up(url) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    r.body?.cancel().catch(() => {});
    return r.status > 0;
  } catch (e) { return e?.name === 'TimeoutError'; }
}

const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Stop a preview that an interrupted siteproof step left running. Every preview is recorded in
 * siteproof/preview.pid (with the step that owns it) while it runs; a step killed outright (SIGKILL: no
 * handler runs) leaves the record behind, and the next step reaps it here instead of failing with
 * "already in use". A preview whose step is still running is never touched: that throws instead.
 * Returns the stale record when it stopped something, else null.
 */
export async function stopStalePreview(pidFile = wd('preview.pid')) {
  const rec = readJson(pidFile, null);
  if (!rec) return null;
  if (rec.owner && rec.owner !== process.pid && processAlive(rec.owner) && alive(rec.pid)) {
    throw new Error(`${rec.url} is in use by another siteproof step that is still running (pid ${rec.owner}, since ${rec.startedAt}). Wait for it to finish, then retry.`);
  }
  const running = rec.pid && alive(rec.pid);
  if (running) await stopTree(rec.pid);
  rmSync(pidFile, { force: true });
  return running ? rec : null;
}

/** Build (if needed) and serve the current checkout. Returns { url, stop }. Throws with the log tail on failure. */
export async function startPreview(cfg = config(), { logFile = wd('logs', 'preview.log'), pidFile = wd('preview.pid'), timeoutMs = 600000 } = {}) {
  const stale = await stopStalePreview(pidFile);
  if (stale) {
    console.error(`[siteproof] stopped a preview an interrupted step left running (pid ${stale.pid}, started ${stale.startedAt})`);
    for (let i = 0; i < 40 && await up(cfg.previewUrl); i++) await sleep(250);
  }
  if (await up(cfg.previewUrl)) throw new Error(`${cfg.previewUrl} is already in use. Stop whatever is serving it, then retry.`);
  if (!cfg.previewBuilds && cfg.buildCommand) {
    const b = sh(cfg.buildCommand, { quiet: true });
    if (b.code !== 0) throw new Error(`build failed before preview:\n${b.out.slice(-3000)}`);
  }
  mkdirSync(join(logFile, '..'), { recursive: true });
  writeFileSync(logFile, '');
  const port = new URL(cfg.previewUrl).port;
  // Its own process group (POSIX), so the whole tree (pnpm → wrangler → workerd) is stopped together.
  const child = spawn(cfg.previewCommand, { shell: true, detached: process.platform !== 'win32', env: { ...process.env, PORT: port, BROWSER: 'none' } });
  writeJson(pidFile, { pid: child.pid, owner: process.pid, url: cfg.previewUrl, command: cfg.previewCommand, startedAt: new Date().toISOString() });
  // Interrupted (agent tool timeout, Ctrl+C): take the preview down with us, then forget it.
  const forget = onExit(() => {
    killTree(child.pid, 'SIGTERM');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 20 && alive(child.pid); i++) Atomics.wait(wait, 0, 0, 100);
    if (alive(child.pid)) killTree(child.pid, 'SIGKILL');
    rmSync(pidFile, { force: true });
  });
  let exited = false;
  child.stdout.on('data', d => appendFileSync(logFile, d));
  child.stderr.on('data', d => appendFileSync(logFile, d));
  child.on('exit', () => { exited = true; });
  const stop = async () => {
    await stopTree(child.pid);
    for (let i = 0; i < 40 && await up(cfg.previewUrl); i++) await sleep(250);
    forget();
    rmSync(pidFile, { force: true });
  };
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (exited) { await stop(); throw new Error(`preview exited early:\n${readFileSync(logFile, 'utf8').slice(-3000)}`); }
    if (await up(cfg.previewUrl)) {
      await fetch(cfg.previewUrl, { signal: AbortSignal.timeout(60000) }).catch(() => {}); // warm the first request so it doesn't skew run 1
      return { url: cfg.previewUrl, stop };
    }
    await sleep(1000);
  }
  await stop();
  throw new Error(`preview did not answer on ${cfg.previewUrl} within ${timeoutMs / 1000}s`);
}

export async function withPreview(fn, cfg = config()) {
  const p = await startPreview(cfg);
  try { return await fn(p.url); } finally { await p.stop(); }
}

// --- git ---

export const TRAILER = 'Siteproof-Fix';

export function currentBranch() { return git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(); }
export function isDirty() { return git(['status', '--porcelain']).stdout.trim() !== ''; }
export const headSha = () => git(['rev-parse', 'HEAD']).stdout.trim();
export const isAncestor = (a, b) => git(['merge-base', '--is-ancestor', a, b]).code === 0;

/**
 * The working tree's state, from `git status -z`: untracked paths (a new directory is one `dir/` entry)
 * and tracked paths with uncommitted changes. siteproof/ is excluded, so it never shows up.
 */
export function treeState() {
  const parts = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']).stdout.split('\0');
  const untracked = [], changed = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const [xy, path] = [e.slice(0, 2), e.slice(3)];
    if (xy === '??') untracked.push(path);
    else if (xy !== '!!') changed.push(path);
    if (/[RC]/.test(xy)) i++; // renames/copies carry the old path as the next entry
  }
  return { untracked, changed };
}

/** Files a commit range adds or changes: [{status, path}] (A, M, D, T…; renames split into D + A). */
export function rangeFiles(from, to = 'HEAD') {
  const parts = git(['diff', '--name-status', '--no-renames', '-z', from, to]).stdout.split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i][0], path: parts[i + 1] });
  return out;
}

/** The given paths that .gitignore rules match, whether or not they're tracked. */
export function ignoredPaths(paths) {
  if (!paths.length) return [];
  const r = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') + '\0', encoding: 'utf8' });
  return (r.stdout ?? '').split('\0').filter(Boolean);
}
export function hasRemote() { return git(['remote', 'get-url', 'origin']).code === 0; }

// Kept Fix commits on this branch, oldest first: [{sha, key, files}]
export function fixCommits(base) {
  const r = git(['log', '--reverse', `--format=%H%x09%(trailers:key=${TRAILER},valueonly,separator=%x2C)`, `${base}..HEAD`]);
  return r.stdout.split('\n').filter(Boolean).map(l => {
    const [sha, key] = l.split('\t');
    return { sha, key: key?.trim() || null, files: git(['show', '--name-only', '--format=', sha]).stdout.split('\n').filter(Boolean) };
  }).filter(c => c.key);
}

// Remove one commit from the branch. Rebase drops it cleanly; on conflict fall back to a revert commit.
export function dropCommit(sha) {
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  if (head === sha) return git(['reset', '--hard', 'HEAD~1']).code === 0 ? 'reset' : 'failed';
  if (git(['rebase', '--onto', `${sha}~1`, sha]).code === 0) return 'rebased';
  git(['rebase', '--abort']);
  if (git(['revert', '--no-edit', sha]).code === 0) return 'reverted';
  git(['revert', '--abort']); // leave the branch exactly as it was; the caller reports it
  return 'failed';
}

// Run fn with the tree at `ref` (detached), then return to the branch, also when the step is interrupted.
export async function atRef(ref, fn) {
  const branch = currentBranch();
  if (git(['checkout', '-q', '--detach', ref]).code !== 0) throw new Error(`cannot check out ${ref}`);
  const back = onExit(() => git(['checkout', '-q', branch]));
  try { return await fn(); } finally { back(); git(['checkout', '-q', branch]); }
}

// Audit-time check results, merged from siteproof/audit/checks-<area>.json (one file per auditor).
export function auditChecks() {
  const dir = wd('audit');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter(f => /^checks(-\w+)?\.json$/.test(f));
  if (!files.length) return null;
  return Object.assign({}, ...files.map(f => readJson(join(dir, f), {}).checks ?? {}));
}
