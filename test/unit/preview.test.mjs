// SP-07: a step killed mid-run (an agent's tool timeout) must not leave its preview server running, and
// a preview orphaned by a hard kill must not block the next step with "already in use".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const projectMjs = pathToFileURL(fileURLToPath(new URL('../../skills/siteproof/scripts/lib/project.mjs', import.meta.url))).href;
const posix = process.platform !== 'win32';

const freePort = () => new Promise((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const up = async (url) => { try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await sleep(100); }
  return false;
}

async function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'siteproof-preview-'));
  const port = await freePort();
  const url = `http://localhost:${port}`;
  writeFileSync(join(dir, 'server.mjs'), "import { createServer } from 'node:http';\ncreateServer((q, s) => s.end('ok')).listen(Number(process.env.PORT));\n");
  writeFileSync(join(dir, 'siteproof.config.json'), JSON.stringify({ previewCommand: 'node server.mjs', previewUrl: url }));
  // A siteproof step that starts the preview and then works for a long time.
  writeFileSync(join(dir, 'step.mjs'), `import { startPreview } from ${JSON.stringify(projectMjs)};\nconst p = await startPreview();\nconsole.log('ready ' + p.url);\nsetInterval(() => {}, 1000);\n`);
  const children = [];
  const step = () => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['step.mjs'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(c);
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; if (out.includes('ready')) resolve(c); });
    c.stderr.on('data', d => { err += d; });
    c.once('exit', (code) => reject(new Error(`step exited ${code}: ${err}`)));
  });
  t.after(async () => {
    for (const c of children) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      const gone = once(c, 'exit');
      c.kill('SIGKILL');
      await gone;
    }
    // Leave nothing running even when an assertion failed.
    const { stopStalePreview } = await import(projectMjs);
    await stopStalePreview(join(dir, 'siteproof', 'preview.pid'));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, url, step };
}

test('SIGTERM to a step stops its preview server', { skip: !posix && 'POSIX signals', timeout: 60_000 }, async (t) => {
  const p = await project(t);
  const c = await p.step();
  assert.ok(await up(p.url));
  const exited = once(c, 'exit');
  c.kill('SIGTERM');
  assert.ok(await until(async () => !(await up(p.url))), 'preview still answering after its step was terminated');
  await exited;
  assert.ok(!existsSync(join(p.dir, 'siteproof', 'preview.pid')), 'pid file removed');
});

test('a preview orphaned by a hard kill is stopped by the next step instead of blocking it', { skip: !posix && 'POSIX signals', timeout: 60_000 }, async (t) => {
  const p = await project(t);
  const first = await p.step();
  first.kill('SIGKILL'); // no handler runs: the preview survives
  await sleep(500);
  assert.ok(await up(p.url), 'orphaned preview still serving');
  assert.ok(existsSync(join(p.dir, 'siteproof', 'preview.pid')), 'the orphan is recorded');
  const second = await p.step(); // used to throw "http://localhost:… is already in use"
  assert.ok(await up(p.url));
  const exited = once(second, 'exit');
  second.kill('SIGTERM');
  assert.ok(await until(async () => !(await up(p.url))));
  await exited;
});

test('a preview whose step is still running is left alone: a second step refuses', { skip: !posix && 'POSIX signals', timeout: 60_000 }, async (t) => {
  const p = await project(t);
  const first = await p.step();
  await assert.rejects(p.step(), /another siteproof step that is still running/);
  assert.ok(await up(p.url), 'the running step keeps its preview');
  const exited = once(first, 'exit');
  first.kill('SIGTERM');
  await exited;
  assert.ok(await until(async () => !(await up(p.url))));
});

test('something else on the preview port is never killed: the step refuses instead', { timeout: 30_000 }, async (t) => {
  const p = await project(t);
  const port = Number(new URL(p.url).port);
  const other = createServer((s) => s.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi')).listen(port);
  t.after(() => other.close());
  await assert.rejects(p.step(), /already in use/);
  assert.ok(other.listening, 'the foreign server is untouched');
});

test('a step interrupted while bisecting returns the checkout to its branch', { skip: !posix && 'POSIX signals', timeout: 30_000 }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'siteproof-atref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'siteproof/x');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'two');
  writeFileSync(join(dir, 'step.mjs'), `import { atRef } from ${JSON.stringify(projectMjs)};\nawait atRef(${JSON.stringify(first)}, () => { console.log('ready'); return new Promise(() => setInterval(() => {}, 1000)); });\n`);
  const c = spawn(process.execPath, ['step.mjs'], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => c.stdout.on('data', d => { if (String(d).includes('ready')) r(); }));
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'detached while probing');
  const exited = once(c, 'exit');
  c.kill('SIGTERM');
  await exited;
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'siteproof/x');
});
