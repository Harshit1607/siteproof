// siteproof's safety rules, in one place for every enforcement point:
//   - harness hooks that block a tool call before it runs (hooks/guard.mjs for Claude Code / Codex / Copilot,
//     extensions/siteproof.ts for pi / omp), where the harness has hooks;
//   - the pipeline itself: `proof.mjs build` rejects a Fix commit that breaks them, so they hold in every
//     harness, hooks or not.
// Always: no .env* edits, no deploys, no force pushes. During a fix run: no lint/TypeScript config changes,
// no loosened build/lint/typecheck scripts and no new error-suppression comments, so a Fix can't pass the
// build by hiding errors.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ENV_FILE = /(^|[\\/])\.env(\.[^\\/]*)?$/i;
export const LINT_TS_CONFIG = /(^|[\\/])(tsconfig[^\\/]*\.json|jsconfig[^\\/]*\.json|\.eslintrc(\.[a-z]+)?|\.eslintignore|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|\.oxlintrc(\.jsonc?)?|oxlint\.jsonc?)$/i;
export const SUPPRESS = /@ts-(ignore|nocheck|expect-error)|eslint-disable|biome-ignore|oxlint-disable|deno-lint-ignore|tslint:disable|\bnoqa\b|ignoreBuildErrors|ignoreDuringBuilds/;
export const PACKAGE_JSON = /(^|[\\/])package\.json$/i;

const ENV_WRITE = /(>|\btee\b|\bcp\b|\bmv\b|\bsed\s+-i|\b(?:Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Rename-Item)\b|\b(?:write|append|copy)File(?:Sync)?\s*\(|\brename(?:Sync)?\s*\()[^|;&]*\.env(\.[\w.-]+)?(\s|$|["'),])/i;

export const REASONS = {
  deploy: 'siteproof blocks deploys (wrangler, Vercel, Netlify, Firebase, Fly, gcloud deploys and deploy scripts). Deploying is your call, not an agent\'s.',
  force: 'siteproof blocks force pushes: history is never rewritten on the remote.',
  env: 'siteproof blocks edits to .env files (secrets).',
  config: 'siteproof never changes lint/TypeScript config during a fix run. Fix the code instead; if it can\'t be fixed, the Fix is undone as broke-build.',
  suppress: (token) => `siteproof never hides errors (${token}) during a fix run. Fix the cause, or let the Fix be undone as broke-build.`,
  scripts: (what) => `siteproof never loosens the build, lint or typecheck scripts during a fix run (${what}). Fix the code instead, or let the Fix be undone as broke-build.`,
};

// --- shell commands ---

/** Simple commands of a command line: split outside quotes at ; & && || | newlines, and the edges of
 * subshells and command substitutions ( ) ` so `(git push -f)` and `$(…)` are read too. Substitutions inside
 * double quotes run as well (`echo "$(wrangler deploy)"`), so they are read as commands of their own. A heredoc
 * that only programs reading it as data take in (`cat`, `git commit -F -`) is not commands; only the substitutions
 * of an unquoted one run. Fed to anything else (`bash`, `ssh host`, `cat <<EOF | sh`), its lines are read as commands.
 * Each command comes with `piped`: whether the previous one's output is its stdin. */
const HEREDOC = /(<<[-~]?[ \t]*(['"]?)(\w+)\2([^\n]*)\n)((?:[^\n]*\n)*?)[ \t]*\3[ \t]*(?=\n|$)/g;
const program = (command) => { const ws = words(command); return tool(ws[programIndex(ws)] ?? ''); };
// Programs that take stdin as data, never as commands.
const readsOnly = (t) => NO_EXEC.has(t) || t === 'git' || t === 'gh';
export function splitCommands(line) {
  const out = [];
  let cur = '', q = null, piped = false;
  const s = String(line ?? '').replace(HEREDOC, (all, head, quote, _d, rest, body, at, text) => {
    const owner = program(text.slice(0, at).split(/[;&|\n()`]/).pop());
    const after = [];
    for (const [k, p] of splitCommands(rest).entries()) { if (p.piped) after.push(program(p.cmd)); else if (k) break; }
    if (![owner, ...after].every(readsOnly)) return all;
    return head + (quote ? '' : (body.match(/\$\([^)]*\)|`[^`]*`/g) ?? []).join('\n'));
  });
  const push = () => { if (cur.trim()) { out.push({ cmd: cur.trim(), piped }); piped = false; } cur = ''; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === '"' && (c === '`' || c === '$' && s[i + 1] === '(')) {
      let j = c === '`' ? i + 1 : i + 2, depth = 1;
      const start = j;
      for (; j < s.length; j++) {
        if (c === '`' ? s[j] === '`' : s[j] === ')' && --depth === 0) break;
        if (c === '$' && s[j] === '(') depth++;
      }
      out.push(...splitCommands(s.slice(start, j)));
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (q) { cur += c; if (c === q) q = null; else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += c + s[++i]; continue; }
    if (';&|\n\r()`'.includes(c)) {
      push();
      if (c === '|') piped = s[i + 1] !== '|' && s[i - 1] !== '|';
      else if (';\n\r'.includes(c) || c === '&' && s[i - 1] !== '|') piped = false;
      continue;
    }
    cur += c;
  }
  push();
  return out;
}

/** Words of a simple command, quotes removed. */
export function words(command) {
  const out = [];
  let cur = '', q = null, has = false;
  const s = String(command ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (c === '\\' && q === '"' && /["\\$`]/.test(s[i + 1] ?? '')) cur += s[++i]; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += c; has = true;
  }
  if (cur || has) out.push(cur);
  return out;
}

// A program word as a tool name: no directory, Windows extension or npx `@version`; npm package names
// of the CLIs mapped to their commands.
const PACKAGE_BIN = { 'netlify-cli': 'netlify', 'firebase-tools': 'firebase', '@opennextjs/cloudflare': 'opennextjs-cloudflare', 'dotenv-cli': 'dotenv' };
const tool = (w) => {
  const pkg = w.toLowerCase().replace(/(.)@[^/]*$/, '$1');
  return PACKAGE_BIN[pkg] ?? pkg.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|ps1|bat)$/i, '');
};

// The first `n` positional words after index i, skipping options (and the values of `withValue` options).
function positionals(ws, i, n, withValue = []) {
  const out = [];
  for (let j = i + 1; j < ws.length && out.length < n; j++) {
    const w = ws[j];
    if (w === '--') continue;
    if (w.startsWith('-')) { if (withValue.includes(w)) j++; continue; }
    out.push(w);
  }
  return out;
}

// git's own options that take a separate value, before the subcommand (`git -C dir -c k=v push`).
const GIT_OPTS_WITH_VALUE = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path', '--list-cmds', '--attr-source'];

function forcePush(ws, i) {
  const sub = positionals(ws, i, 1, GIT_OPTS_WITH_VALUE)[0];
  if (sub !== 'push') return false;
  const args = ws.slice(ws.indexOf('push', i + 1) + 1);
  return args.some(a => /^--(force|force-with-lease|force-if-includes|mirror)(=|$)/.test(a) || /^-[a-zA-Z0-9]*f/.test(a) && !a.startsWith('--') || /^\+./.test(a));
}

const VERCEL_SAFE = new Set(['dev', 'env', 'link', 'pull', 'build', 'login', 'logout', 'whoami', 'logs', 'ls', 'list', 'inspect', 'help', 'init', 'switch', 'teams', 'project', 'projects', 'domains', 'dns', 'certs', 'secrets', 'git', 'telemetry', 'integration', 'bisect', 'open', 'target', 'cache', 'mcp', 'curl', 'httpstat', 'blob']);
const WRANGLER_OPTS_WITH_VALUE = ['-e', '--env', '-c', '--config', '--cwd', '--name'];

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
const PM_OPTS_WITH_VALUE = ['--filter', '-F', '--prefix', '-C', '--dir', '--workspace', '-w', '--cwd'];
// Index of a package manager's first positional word (its command, a script or a local bin).
function pmCommandIndex(ws, i) {
  let j = i + 1;
  while (j < ws.length && ws[j].startsWith('-')) j += PM_OPTS_WITH_VALUE.includes(ws[j]) ? 2 : 1;
  return j;
}

// `strict`: the word was found among another program's arguments, so only an explicit deploy counts.
function deploy(ws, i, strict = false) {
  const t = tool(ws[i]);
  const rest = ws.slice(i + 1);
  if (t === 'wrangler') {
    const [a, b] = positionals(ws, i, 2, WRANGLER_OPTS_WITH_VALUE);
    return ['deploy', 'publish', 'rollback'].includes(a)
      || a === 'versions' && ['deploy', 'upload'].includes(b)
      || a === 'pages' && ['deploy', 'publish'].includes(b)
      || a === 'triggers' && b === 'deploy';
  }
  if (t === 'opennextjs-cloudflare') return ['deploy', 'upload'].includes(positionals(ws, i, 1)[0]);
  if (t === 'vercel') {
    if (rest.some(a => /^--prod(=|$)/.test(a))) return true;
    const [sub] = positionals(ws, i, 1, ['--scope', '--token', '-t', '-S', '--cwd', '-A', '--local-config', '-Q', '--global-config', '--team', '-T']);
    if (strict) return ['deploy', 'promote', 'redeploy', 'rollback', 'alias'].includes(sub);
    if (!sub) return !rest.some(a => /^(-v|--version|-h|--help)$/.test(a));
    return !VERCEL_SAFE.has(sub); // deploy, promote, redeploy, rollback, alias, or a path to deploy
  }
  if (t === 'netlify' || t === 'ntl') return positionals(ws, i, 1)[0] === 'deploy';
  if (t === 'firebase') return /(^|:)deploy$/.test(positionals(ws, i, 1, ['-P', '--project'])[0] ?? '');
  if (t === 'fly' || t === 'flyctl') return positionals(ws, i, 1)[0] === 'deploy';
  if (t === 'gcloud') return positionals(ws, i, 3).includes('deploy');
  if (t === 'amplify') return positionals(ws, i, 1)[0] === 'publish';
  if (t === 'railway') return ['up', 'deploy', 'redeploy'].includes(positionals(ws, i, 1)[0]);
  if (PACKAGE_MANAGERS.includes(t)) {
    // `npm run deploy`, `pnpm --filter web run deploy:prod`, `yarn deploy`: any package script named deploy*.
    const [a, b] = positionals(ws, i, 2, PM_OPTS_WITH_VALUE);
    const script = ['run', 'run-script'].includes(a) ? b : a;
    return /^deploy([:-]|$)/.test(script ?? '');
  }
  return false;
}

// Index of the program a simple command runs, past `VAR=value` prefixes and wrappers (`sudo`, `env`,
// `npx`, `pnpm dlx`, `timeout 60`, …) and their options.
const WRAPPERS = new Set(['sudo', 'env', 'exec', 'time', 'timeout', 'nohup', 'nice', 'xargs', 'stdbuf', 'npx', 'pnpx', 'bunx', 'dotenv', 'env-cmd', 'cross-env']);
const WRAPPER_OPTS_WITH_VALUE = ['-p', '--package', '-u', '--user', '-g', '--group', '-n', '-e', '-C', '--chdir', '-k', '-s', '--signal', '--kill-after', '-I', '-P', '-L', '-d', '-a', '-f', '--file'];
const isAssignment = (w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
function programIndex(ws) {
  let i = 0;
  for (;;) {
    while (i < ws.length && isAssignment(ws[i])) i++;
    if (i >= ws.length) return i;
    const t = tool(ws[i]);
    let wrapped = WRAPPERS.has(t);
    if (!wrapped && PACKAGE_MANAGERS.includes(t)) {
      const j = pmCommandIndex(ws, i);
      if (['exec', 'x', 'dlx'].includes(ws[j])) { i = j; wrapped = true; }
    }
    if (!wrapped) return i;
    i++;
    while (i < ws.length && (ws[i].startsWith('-') || isAssignment(ws[i]))) {
      if (ws[i] === '--') { i++; break; }
      if (WRAPPER_OPTS_WITH_VALUE.includes(ws[i])) i++;
      i++;
    }
    if (t === 'timeout') i++; // its duration
  }
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd']);
// Programs judged above by what they run. Any other program may run its arguments (`doppler run …`, `ssh host …`,
// `watch …`, `concurrently "…"`), so they are searched for a deploy or force push, unless it only prints or reads them.
const DEPLOY_TOOLS = new Set(['wrangler', 'opennextjs-cloudflare', 'vercel', 'netlify', 'ntl', 'firebase', 'fly', 'flyctl', 'gcloud', 'amplify', 'railway']);
const NO_EXEC = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'less', 'more', 'head', 'tail', 'ls', 'cd', 'mkdir', 'touch', 'rm', 'test', 'tee', 'Write-Output', 'Write-Host', 'Select-String', 'Get-Content']);
// siteproof's own scripts (`node S/proof.mjs undo … --detail "…"`) only record their arguments.
const SITEPROOF_SCRIPT = /(^|[\\/])(proof|plan|ship|git|measure|screenshot|setup|checks[\\/]run)\.mjs$/;

// `strict`: a command line found among another program's arguments (prose, a sed expression, …): only an
// explicit deploy counts.
function programReason(ws, i, strict = false) {
  if (i >= ws.length) return null;
  // A quoted command line in the program position: `execSync('wrangler deploy')` once split at the parentheses.
  if (/\s/.test(ws[i])) { const r = commandReason(ws[i], true); if (r) return r; }
  const t = tool(ws[i]);
  if (t === 'git' && forcePush(ws, i)) return REASONS.force;
  if (deploy(ws, i, strict)) return REASONS.deploy;
  // A command line run by another program: `bash -c "…"`, `powershell -Command …`, `cmd /c …`, `eval "…"`.
  if (t === 'eval') return commandReason(ws.slice(i + 1).join(' '), strict);
  if (SHELLS.has(t)) {
    const c = ws.findIndex((w, j) => j > i && /^(-[a-z]*c|-command|\/c|\/k)$/i.test(w));
    if (c > 0) return commandReason(ws.slice(c + 1).join(' '), strict);
  }
  // `pnpm wrangler deploy`, `yarn vercel --prod`: a package manager running a local bin.
  if (PACKAGE_MANAGERS.includes(t)) return programReason(ws, pmCommandIndex(ws, i), strict);
  if (t === 'git' || t === 'gh' || t === 'eval' || SHELLS.has(t) || DEPLOY_TOOLS.has(t) || NO_EXEC.has(t) || NO_EXEC.has(ws[i])) return null;
  if (t === 'node' && SITEPROOF_SCRIPT.test(ws[i + 1] ?? '')) return null;
  for (let j = i + 1; j < ws.length; j++) {
    if (tool(ws[j]) === 'git' && forcePush(ws, j)) return REASONS.force;
    if (deploy(ws, j, true)) return REASONS.deploy;
    if (/\s/.test(ws[j])) { const r = commandReason(ws[j].replace(/^-[^=\s]*=/, ''), true); if (r) return r; }
  }
  return null;
}

// The floor: whatever the parsing below makes of a command line, these always block, prose included.
const DEPLOY_ANYWHERE = /\bwrangler(\.cmd)?\s+(deploy|publish)\b|\bopennextjs-cloudflare\s+deploy\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?deploy\b/;
const FORCE_FLAG = /(\s--force(-with-lease|-if-includes)?\b|\s-[a-zA-Z]*f\b|\s\+\S+)/;
// Pieces of a command line between ; & | and newlines outside quotes.
function segments(line) {
  const out = [];
  let cur = '', q = null;
  for (const c of line) {
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (';&|\n'.includes(c)) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  return [...out, cur];
}

export function commandReason(command, strict = false) {
  const c = String(command ?? '');
  if (ENV_WRITE.test(c)) return 'siteproof blocks writes to .env files (secrets).';
  if (DEPLOY_ANYWHERE.test(c)) return REASONS.deploy;
  if (segments(c).some(p => /\bgit\s+push\b/.test(p) && FORCE_FLAG.test(p))) return REASONS.force;
  let stages = [];
  for (const { cmd, piped } of splitCommands(c)) {
    const ws = words(cmd);
    const r = programReason(ws, programIndex(ws), strict);
    if (r) return r;
    // `echo "wrangler deploy" | bash`: what earlier stages print is read as commands by an executing program.
    const t = program(cmd);
    if (piped && !readsOnly(t)) {
      for (const stage of stages) {
        const sw = words(stage), k = programIndex(sw);
        if (!NO_EXEC.has(tool(sw[k] ?? ''))) continue;
        const fed = commandReason(sw.slice(k + 1).filter(w => !w.startsWith('-')).join('\n'), !SHELLS.has(t));
        if (fed) return fed;
      }
    }
    stages = piped ? [...stages, cmd] : [cmd];
  }
  return null;
}

// --- edits ---

// The scripts the fix workflow runs as its build gate (config() in project.mjs).
const GATE_SCRIPT = /"(build|lint|typecheck|type-check)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const LOOSEN = [
  [/--no-lint\b/, '--no-lint'],
  [/--no-type-?check\b/, '--no-typecheck'],
  [/--no-verify\b/, '--no-verify'],
  [/\|\|\s*(true|:|exit\s+0)(\s|$)/, '|| true'],
  [/;\s*(true|exit\s+0)(\s|$)/, '; exit 0'],
  [/^\s*(echo|true|exit\s+0|:)(\s|$)/, 'a no-op'],
  [/--quiet\b/, '--quiet'],
  [/--max-warnings[= ]+[1-9]/, '--max-warnings > 0'],
];
const gateScripts = (text) => Object.fromEntries([...String(text ?? '').matchAll(GATE_SCRIPT)].map(m => [m[1], m[2]]));

/**
 * A package.json change that weakens the build gate: a build/lint/typecheck script removed, replaced by
 * something that no longer runs the old command, or given a flag or no-op that hides failures.
 * `added`/`removed`: the changed text. Returns a description, or null.
 */
export function scriptsLoosened(added, removed) {
  const now = gateScripts(added), before = gateScripts(removed);
  for (const [name, old] of Object.entries(before)) {
    if (!(name in now)) return `"${name}" script removed`;
    if (!now[name].includes(old)) return `"${name}" changed from "${old}" to "${now[name]}"`;
  }
  for (const [name, cmd] of Object.entries(now)) {
    for (const [re, label] of LOOSEN) {
      if (re.test(cmd) && !re.test(before[name] ?? '')) return `"${name}": ${label}`;
    }
  }
  return null;
}

const SUPPRESS_ALL = new RegExp(SUPPRESS.source, 'g');
const suppressions = (text) => {
  const n = {};
  for (const [m] of String(text ?? '').matchAll(SUPPRESS_ALL)) n[m] = (n[m] ?? 0) + 1;
  return n;
};

/** A suppression token that `added` holds more often than `removed`, or null. */
export function suppressionAdded(added, removed) {
  const now = suppressions(added), before = suppressions(removed);
  return Object.keys(now).find(m => now[m] > (before[m] ?? 0)) ?? null;
}

/**
 * One tool call, reduced by a harness adapter to: a shell `command`, or an edit's `paths` plus the text it
 * `added` / `removed` (when the harness exposes it). A `wholeFile` write is compared against the files on disk
 * under `cwd`. Returns the reason to block, or null.
 */
export function decide({ command, paths = [], added = '', removed = '', wholeFile = false, cwd }, fixing) {
  if (command !== undefined) return commandReason(command);
  if (paths.some(p => ENV_FILE.test(p))) return REASONS.env;
  if (!fixing) return null;
  if (paths.some(p => LINT_TS_CONFIG.test(p))) return REASONS.config;
  if (wholeFile && cwd) removed = paths.map(p => { try { return readFileSync(resolve(cwd, p), 'utf8'); } catch { return ''; } }).join('\n');
  const loosened = paths.some(p => PACKAGE_JSON.test(p)) && scriptsLoosened(added, removed);
  if (loosened) return REASONS.scripts(loosened);
  const token = suppressionAdded(added, removed);
  return token ? REASONS.suppress(token) : null;
}

/**
 * Files touched by a patch, with the lines each one adds and removes. Reads both `git diff` / `git show`
 * output and Codex-style apply_patch text (`*** Update File: path`).
 */
export function parsePatch(text) {
  const files = new Map();
  const file = (p) => {
    const path = p.trim().replace(/^"|"$/g, '');
    if (!files.has(path)) files.set(path, { path, added: [], removed: [] });
    return files.get(path);
  };
  let cur = null;
  let inHunk = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let m;
    if ((m = line.match(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/))) { cur = file(m[1]); inHunk = true; continue; }
    if ((m = line.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/))) { file(m[1]); cur = file(m[2]); inHunk = false; continue; }
    if (!inHunk && (m = line.match(/^(?:---|\+\+\+) (.+)$/))) {
      if (m[1] !== '/dev/null') cur = file(m[1].replace(/^"?[ab]\//, ''));
      continue;
    }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!cur || !inHunk) continue;
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  return [...files.values()].map(f => ({ path: f.path, added: f.added.join('\n'), removed: f.removed.join('\n') }));
}

/** Rule breaks in one Fix commit's diff (`git show --format= --unified=0 <sha>`). Empty when clean. */
export function diffViolations(diffText) {
  const out = [];
  for (const f of parsePatch(diffText)) {
    if (ENV_FILE.test(f.path)) out.push(`${f.path}: ${REASONS.env}`);
    else if (LINT_TS_CONFIG.test(f.path)) out.push(`${f.path}: ${REASONS.config}`);
    else if (PACKAGE_JSON.test(f.path)) { const l = scriptsLoosened(f.added, f.removed); if (l) out.push(`${f.path}: ${REASONS.scripts(l)}`); }
    const token = suppressionAdded(f.added, f.removed);
    if (token) out.push(`${f.path}: ${REASONS.suppress(token)}`);
  }
  return out;
}
