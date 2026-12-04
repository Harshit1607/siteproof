// A tiny static "project" for driving siteproof's real scripts without Next.js: a git repo with a
// 30-line static server as its preview. A whole plan → preflight → baseline → build → checks run takes
// about 30s, so pipeline behaviour can be tested quickly. Not a test file itself (no `.test.mjs`).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS = fileURLToPath(new URL('../../skills/siteproof/scripts/', import.meta.url));

// Serves public/: "/" → index.html, "/about" → about.html, other files as-is; everything else 404.
const SERVER = `import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
const types = { '.html': 'text/html; charset=utf-8', '.xml': 'application/xml', '.txt': 'text/plain', '.png': 'image/png' };
createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  for (const f of p === '/' ? ['index.html'] : [p.slice(1), p.slice(1) + '.html']) {
    try {
      const body = await readFile(join('public', f));
      res.writeHead(200, { 'content-type': types[extname(f)] ?? 'application/octet-stream' });
      return res.end(body);
    } catch {}
  }
  res.writeHead(404, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>Not found</title><h1>Not found</h1>');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

export const page = ({ title, canonical, body = '', links = [] }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<meta name="description" content="${title} at Mini Co.">
${canonical ? `<link rel="canonical" href="${canonical}">` : ''}
</head><body><h1>${title}</h1><p>${body || `${title} is a page of the Mini Co. test site, with enough words to read.`}</p>
${links.map(l => `<a href="${l}">${l}</a>`).join(' ')}
</body></html>
`;

export async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** files: { 'public/index.html': '…', … }. Returns helpers bound to a fresh git repo; t: removes it afterwards. */
export async function miniProject(files, { config = {}, t } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'siteproof-mini-'));
  t?.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'site');
  const port = await freePort();
  const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  const git = (...a) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const node = (script, ...args) => {
    const r = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const nodeOk = (script, ...args) => {
    const r = node(script, ...args);
    if (r.code !== 0) throw new Error(`${script} ${args.join(' ')} exited ${r.code}\n${r.out}\n${r.err}`);
    return r;
  };
  mkdirSync(dir, { recursive: true });
  put('server.mjs', SERVER);
  put('package.json', JSON.stringify({ name: 'mini', private: true, type: 'module' }, null, 2));
  put('siteproof.config.json', JSON.stringify({ previewCommand: 'node server.mjs', previewUrl: `http://localhost:${port}`, runs: 1, ...config }, null, 2));
  for (const [f, s] of Object.entries(files)) put(f, s);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'siteproof-test');
  git('config', 'user.email', 'test@siteproof.local');
  git('add', '-A');
  git('commit', '-q', '-m', 'mini site');
  return { dir, port, url: `http://localhost:${port}`, put, git, node, nodeOk };
}

// A Plan Fix with defaults filled in.
export const fix = (key, area, extra = {}) => ({
  key, area, title: `Fix ${key}`, why: `evidence for ${key}`, impact: 4, effort: 'S', confidence: 0.9, risk: 'none',
  findingIds: [`f-${key}`], checkIds: [], ...extra,
});

/** Audit leftovers + preflight: Plan with `fixes` all ticked, siteproof/<date> branch created. */
export function planAndPreflight(p, fixes, { prodUrl = 'https://mini.example' } = {}) {
  p.nodeOk('plan.mjs', 'init');
  p.put('siteproof/audit/meta.json', JSON.stringify({ url: prodUrl }));
  p.put('siteproof/fixes.json', JSON.stringify(fixes, null, 2));
  p.nodeOk('plan.mjs', 'validate');
  p.nodeOk('plan.mjs', 'render', '--url', prodUrl);
  return JSON.parse(p.nodeOk('git.mjs', 'preflight').out);
}
