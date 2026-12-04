#!/usr/bin/env node
// Proof for the siteproof fix workflow. Run from the target project's root, on the siteproof branch.
//   node proof.mjs baseline                         preview of unmodified main → scores, checks, screenshots
//   node proof.mjs build <key>                      rules + build (+lint, +typecheck) after the fixer's commit; exit 1 on failure,
//                                                   exit 3 when the Fix isn't exactly one commit with its trailer (or left changes outside it)
//   node proof.mjs undo <key> --reason <r> [--log f] [--detail s]   drop the Fix's commit(s), record why
//   node proof.mjs speed <key>                      measure vs the previous kept step; keep or undo
//   node proof.mjs checks                           SEO/GEO check flips vs Baseline; undo unproven/regressing Fixes
//   node proof.mjs ui                               screenshots vs Baseline; bisect + undo UI changers; final numbers
//   node proof.mjs status                           one line per Fix
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { measure } from './measure.mjs';
import { runChecks } from './checks/run.mjs';
import { capture, diffImages, shotName, WIDTHS } from './screenshot.mjs';
import { speedVerdict, checkFlipVerdict, uiVerdict, bisect, regressedAt } from './lib/decide.mjs';
import { routeOfFile, uiPages } from './lib/routes.mjs';
import { DIR, wd, readJson, writeJson, config, sh, git, withPreview, fixCommits, dropCommit, atRef, TRAILER, headSha, isAncestor, treeState, rangeFiles, ignoredPaths } from './lib/project.mjs';
import { diffViolations, junkPath } from './lib/rules.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { reason: { type: 'string' }, log: { type: 'string' }, detail: { type: 'string' } } });
const [cmd, key] = positionals;

const run = readJson(wd('run.json'));
const save = () => writeJson(wd('run.json'), run);
const fixesRaw = readJson(wd('fixes.json'));
const fixes = Array.isArray(fixesRaw) ? fixesRaw : fixesRaw.fixes;
const byKey = new Map(fixes.map(f => [f.key, f]));
const cfg = config();
const slug = (k) => k.replace(/[^a-z0-9.-]+/gi, '_');
const pick = (s) => ({ mobile: s.mobile, desktop: s.desktop, samples: s.samples }); // samples feed the noise check
const log = (...a) => console.error('[siteproof]', ...a);
const record = (k, patch) => { run.fixes[k] = { ...run.fixes[k], ...patch, key: k }; save(); };
const kept = (statuses = ['applied', 'kept']) => fixCommits(run.base).filter(c => statuses.includes(run.fixes[c.key]?.status));
const ids = (xs) => xs.map(c => `\`${c}\``).join(', ');

// Every Proof run checks the Baseline's pages: before and after must judge the same sample, or a Fix
// that makes new pages discoverable (a sitemap, server-rendered links) is blamed for their problems.
const checksAt = (url, only, sample = run.baseline?.sample) =>
  runChecks(url, { siteOrigin: run.auditUrl ?? undefined, pages: cfg.pages, only, sample });

// A check siteproof couldn't measure (a page that timed out, a crashed check) gets one more try on the
// same preview before anything is concluded from it. What's still inconclusive then stays inconclusive.
async function checksSure(url, only, sample = run.baseline?.sample) {
  const res = await checksAt(url, only, sample);
  const unsure = Object.keys(res.checks).filter(id => res.checks[id].state === 'inconclusive');
  if (!unsure.length) return res;
  log(`Could not measure ${ids(unsure)}; checking them once more…`);
  const again = await checksAt(url, unsure, sample);
  return { ...res, checks: { ...res.checks, ...again.checks } };
}

// Untracked files that appear while siteproof builds, serves and measures (Lighthouse profiles, preview
// state, build caches) are recorded so `build` can refuse them in a Fix commit, and tracked files a build
// rewrites are reported: a Fix commit must hold only what the fixer meant to change.
async function tracked(what, fn) {
  const before = treeState();
  try { return await fn(); } finally {
    const after = treeState();
    const added = after.untracked.filter(p => !before.untracked.includes(p));
    if (added.length) {
      run.generated = [...new Set([...(run.generated ?? []), ...added])];
      save();
      log(`${what} left new untracked files (never part of a Fix): ${added.slice(0, 5).join(', ')}${added.length > 5 ? ` and ${added.length - 5} more` : ''}`);
    }
    const changed = after.changed.filter(p => !before.changed.includes(p));
    if (changed.length) {
      run.rewritten = [...new Set([...(run.rewritten ?? []), ...changed])];
      save();
      log(`warning: ${what} changed tracked files: ${changed.join(', ')}. Commit them on main (or make the build stop rewriting them) before the next siteproof run.`);
    }
  }
}
const previewed = (what, fn) => tracked(what, () => withPreview(fn, cfg));

const generated = (p) => (run.generated ?? []).some(g => p === g || (g.endsWith('/') && p.startsWith(g)));
// Untracked files a fixer created: not siteproof's own folder, not made by siteproof's steps, not junk.
const looseFiles = () => treeState().untracked.filter(p => !p.startsWith(`${DIR}/`) && !generated(p) && !junkPath(p));

/**
 * Undo Fix k. The Fix being worked on (the commits since run.lastHead, when k's commit is among them or
 * k never committed) is removed whole: extra commits, uncommitted edits and files it created. An earlier
 * kept Fix is dropped by its commit.
 */
function undo(k, patch) {
  const c = fixCommits(run.base).find(x => x.key === k);
  const head = headSha();
  const lh = run.lastHead;
  const attempt = lh && isAncestor(lh, head) &&
    (!c || git(['rev-list', `${lh}..${head}`]).stdout.split('\n').includes(c.sha));
  let how;
  if (attempt) {
    how = git(['reset', '--hard', lh]).code !== 0 ? 'failed' : head === lh ? 'no-commit' : 'reset';
    if (how !== 'failed') for (const p of looseFiles()) rmSync(p, { recursive: true, force: true });
  } else how = c ? dropCommit(c.sha) : 'no-commit';
  if (how === 'failed') throw new Error(`could not undo ${k}; resolve git state by hand`);
  run.lastHead = headSha();
  record(k, { ...patch, undone: how, parent: undefined });
  log(`undid ${k} (${how}): ${patch.status}${patch.detail ? ` — ${patch.detail}` : ''}`);
}

/**
 * The Fix must be exactly one commit on top of where the previous Fix ended, carrying its trailer, with
 * nothing left outside it. Returns the commit's parent, or exits 3 with what the fixer must do.
 */
function fixCommitOrExit(k) {
  const refuse = (msg) => { console.error(msg); process.exit(3); };
  const head = headSha();
  // A repeat of `build` for the same Fix (after a repair) measures from the same parent.
  const parent = run.fixes[k]?.parent ?? run.lastHead ?? git(['rev-parse', 'HEAD~1']).stdout.trim();
  if (!isAncestor(parent, head)) refuse(`HEAD no longer contains ${parent.slice(0, 12)}, where this Fix had to start. The fixer must only add its own commit on top; it may never rewrite earlier commits.`);
  const commits = git(['rev-list', `${parent}..${head}`]).stdout.split('\n').filter(Boolean);
  const trailer = git(['log', '-1', `--format=%(trailers:key=${TRAILER},valueonly)`]).stdout.trim();
  if (!commits.length || trailer !== k) {
    refuse(`HEAD is not a commit for ${k} (trailer "${TRAILER}: ${k}" missing). The fixer must commit each Fix with that trailer.`);
  }
  if (commits.length > 1) {
    refuse(`${commits.length} commits since the previous Fix (${parent.slice(0, 12)}): a Fix must be exactly one commit, or the rules and undo only see part of it.\n` +
      `The fixer squashes its own commits: git reset --soft ${parent} && git commit -m "siteproof(<area>): <title>" -m "<what changed>" -m "${TRAILER}: ${k}"`);
  }
  const changed = treeState().changed.filter(p => !(run.rewritten ?? []).includes(p)); // the build's own rewrites, warned about already
  const loose = looseFiles();
  if (changed.length || loose.length) {
    refuse(`The Fix left changes outside its commit, so the commit isn't what Proof would measure:\n${[...changed.map(p => `  modified  ${p}`), ...loose.map(p => `  untracked ${p}`)].join('\n')}\n` +
      `If the Fix needs them: git add -- <those paths> && git commit --amend --no-edit. If not, the fixer restores or deletes what it changed.`);
  }
  return parent;
}

/**
 * Files the Fix commit adds that no Fix needs: junk-looking paths, files siteproof's own steps created,
 * git-ignored files. One rule break per junk root (a 172-file Chrome profile is one line), with the fix.
 */
function strayFiles(parent) {
  const added = rangeFiles(parent).filter(f => f.status === 'A').map(f => f.path);
  const ignored = new Set(ignoredPaths(added));
  const bad = (p) => junkPath(p) || generated(p);
  const rootOf = (p) => {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) { const dir = segs.slice(0, i).join('/') + '/'; if (bad(dir)) return dir; }
    return p;
  };
  const groups = new Map();
  for (const p of added.filter(p => bad(p) || ignored.has(p))) {
    const root = rootOf(p);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p);
  }
  return [...groups].map(([root, files]) => {
    const isDir = root.endsWith('/');
    const whole = isDir && !git(['ls-tree', '--name-only', parent, '--', root.slice(0, -1)]).stdout.trim();
    const what = generated(root) || generated(files[0]) ? 'created by a siteproof build, preview or Lighthouse run'
      : junkPath(root) || junkPath(files[0]) ? 'build output, cache, log, editor or browser-profile file' : 'git-ignored';
    const rm = whole ? `git rm -r -q --cached -- "${root.slice(0, -1)}"` : `git rm -q --cached -- ${files.slice(0, 5).map(f => `"${f}"`).join(' ')}${files.length > 5 ? ' …' : ''}`;
    return `${root}${isDir ? ` (${files.length} file${files.length === 1 ? '' : 's'}, e.g. ${files.slice(0, 3).join(', ')})` : ''}: not part of the Fix (${what}). ` +
      `Take it out of the commit: ${rm} && git commit --amend --no-edit. Stage only the files the Fix edits (git add -- <files>), never git add -A.`;
  });
}

function unprovenDetail(r, checks) {
  if (r.stillFailing.length) return `checks still failing after the Fix: ${ids(r.stillFailing)}`;
  if (r.inconclusive.length) return `could not measure ${r.inconclusive.map(c => `\`${c}\` (${checks[c]?.inconclusive ?? 'no result'})`).join(', ')} after the Fix, even on a second try, so it isn't proven`;
  if (r.unknownBefore.length) return `the Baseline could not measure ${ids(r.unknownBefore)}, so there is no fail → pass to show`;
  return 'its checks already passed on the Baseline, so there was nothing to prove';
}

if (cmd === 'baseline') {
  if (headSha() !== run.base) throw new Error('baseline must run before any Fix is applied (HEAD != base)');
  const res = await previewed('The Baseline', async (url) => {
    log(`Baseline on ${url} (${cfg.runtime}): Lighthouse ×${cfg.runs} mobile + desktop…`);
    const scores = await measure(url, { runs: cfg.runs });
    log('Baseline checks…');
    const checks = await checksSure(url, undefined, null); // discovers the pages every later Proof run checks
    log(`Baseline screenshots of ${checks.pages.length} pages…`);
    await capture(url, checks.pages, wd('shots', 'baseline'), { hideSelectors: cfg.hideSelectors });
    return { scores, checks };
  });
  writeJson(wd('proof', 'baseline-scores.json'), res.scores);
  writeJson(wd('proof', 'baseline-checks.json'), res.checks);
  run.runtime = cfg.runtime;
  run.baseline = { scores: pick(res.scores), checks: res.checks.checks, sample: res.checks.pages, at: new Date().toISOString() };
  run.lastKept = run.baseline.scores;
  run.lastHead = run.base;
  save();
  const c = res.checks.checks;
  const failing = Object.keys(c).filter(k => c[k].state === 'fail');
  const unsure = Object.keys(c).filter(k => c[k].state === 'inconclusive');
  console.log(JSON.stringify({ baseline: run.baseline.scores, failingChecks: failing, inconclusiveChecks: Object.fromEntries(unsure.map(k => [k, c[k].inconclusive])), pages: res.checks.pages, ...(res.checks.error ? { error: res.checks.error } : {}) }, null, 2));
  if (unsure.length) log(`could not measure ${ids(unsure)} on the Baseline: Fixes for them can't be proven this run.`);
  if (res.checks.error) {
    console.error(`The local preview's ${res.checks.error}: Proof against it would mean nothing. Fix the preview (siteproof.config.json previewCommand/previewUrl), then run the Baseline again.`);
    process.exit(1);
  }
} else if (cmd === 'build') {
  if (!byKey.has(key)) throw new Error(`unknown Fix ${key}`);
  const parent = fixCommitOrExit(key);
  // The rules run here as well as in harness hooks, so they hold in harnesses without hooks. They see
  // every file the Fix commit adds or changes, not only its text diff.
  const violations = [
    ...diffViolations(git(['diff', '--unified=0', '--no-color', '--no-ext-diff', parent, 'HEAD']).stdout),
    ...strayFiles(parent),
  ];
  const steps = [['build', cfg.buildCommand], ['lint', cfg.lintCommand], ['typecheck', cfg.typecheckCommand]].filter(([, c]) => c);
  let out = violations.length ? `\n$ siteproof rules\n${violations.join('\n')}\nAmend the Fix commit as each line says, and fix causes in the code, never by loosening the rules.\n` : '';
  let failed = violations.length ? 'rules' : null;
  if (!failed) {
    await tracked(`Building ${key}`, async () => {
      for (const [name, c] of steps) {
        log(`${name}: ${c}`);
        const r = sh(c, { quiet: true });
        out += `\n$ ${c}\n${r.out}`;
        if (r.code !== 0) { failed = name; break; }
      }
    });
  }
  const logFile = wd('logs', `${slug(key)}-build.log`);
  mkdirSync(wd('logs'), { recursive: true });
  writeFileSync(logFile, out);
  record(key, { status: 'applied', attempts: (run.fixes[key]?.attempts ?? 0) + 1, area: byKey.get(key).area, parent });
  if (failed) {
    console.log(JSON.stringify({ ok: false, step: failed, log: logFile, tail: out.slice(-2500) }, null, 2));
    process.exit(1);
  }
  run.lastHead = headSha(); // the next Fix's single commit starts here
  save();
  console.log(JSON.stringify({ ok: true, steps: ['rules', ...steps.map(s => s[0])] }));
} else if (cmd === 'undo') {
  if (!values.reason) throw new Error('--reason required');
  const logText = values.log && existsSync(values.log) ? readFileSync(values.log, 'utf8').slice(-6000) : undefined;
  undo(key, { status: values.reason, detail: values.detail, log: logText, area: byKey.get(key)?.area });
} else if (cmd === 'speed') {
  const fix = byKey.get(key);
  if (fix?.area !== 'Speed') throw new Error(`${key} is not a Speed Fix`);
  log(`Measuring ${key} (target ${fix.targetMetric}) ×${cfg.runs} against the previous kept step…`);
  const after = await previewed(`Measuring ${key}`, (url) => measure(url, { runs: cfg.runs }));
  writeJson(wd('proof', `${slug(key)}-scores.json`), after);
  const v = speedVerdict(run.lastKept, pick(after), fix.targetMetric);
  const numbers = { before: run.lastKept, after: pick(after) };
  if (v.keep) {
    record(key, { status: 'kept', area: 'Speed', result: v.reason, numbers });
    run.lastKept = pick(after);
    save();
  } else {
    undo(key, { status: 'failed-proof', area: 'Speed', detail: v.reason, numbers });
  }
  console.log(JSON.stringify({ key, keep: v.keep, reason: v.reason, regressions: v.regressions }, null, 2));
} else if (cmd === 'checks') {
  let after;
  for (let round = 0; round < 20; round++) {
    const pending = kept(['applied']).map(c => byKey.get(c.key)).filter(f => f.area !== 'Speed');
    if (!pending.length) break;
    log(`Round ${round + 1}: running checks on ${pending.length} SEO/GEO Fixes (the Baseline's ${run.baseline.sample.length} pages)…`);
    after = await previewed('The checks', (url) => checksSure(url));
    const v = checkFlipVerdict(run.baseline.checks, after.checks, pending);
    const unproven = v.results.filter(r => !r.proven);
    if (unproven.length) {
      for (const r of unproven) undo(r.key, { status: 'failed-proof', detail: unprovenDetail(r, after.checks), failures: Object.fromEntries(r.stillFailing.map(c => [c, after.checks[c]?.failures])) });
      continue; // re-check without them: their removal can change other results
    }
    if (v.regressions.length) {
      const commits = kept();
      log(`Checks ${v.regressions.join(', ')} went pass → fail; bisecting ${commits.length} commits…`);
      const idx = await bisect(commits, (n) => atRef(commits[n - 1].sha, async () => {
        const r = await previewed('A bisect step', (url) => checksSure(url, v.regressions));
        const step = regressedAt(v.regressions, r.checks);
        if (step.unmeasured.length) log(`Bisect step at ${commits[n - 1].key} could not measure ${ids(step.unmeasured)}, even on a second try; counted as bad so blame can't move to a later Fix.`);
        return step.bad;
      }));
      const culprit = commits[idx];
      undo(culprit.key, { status: 'failed-proof', detail: `made passing checks fail: ${ids(v.regressions)}` });
      continue;
    }
    // Couldn't measure, even on a second try: nothing is known, so it's no regression (and no proof).
    if (v.inconclusive.length) log(`could not measure ${ids(v.inconclusive)} after the Fixes; reported in the PR, not counted as a regression.`);
    for (const r of v.results) record(r.key, { status: 'kept', flipped: r.flipped, result: `flipped ${ids(r.flipped)} fail → pass` });
    break;
  }
  if (after) writeJson(wd('proof', 'after-checks.json'), after);
  console.log(JSON.stringify(Object.values(run.fixes).filter(f => f.area !== 'Speed').map(f => ({ key: f.key, status: f.status, result: f.result ?? f.detail })), null, 2));
} else if (cmd === 'ui') {
  // Idempotent: the step costs a build plus a full Lighthouse pass, so a repeat on the same commit
  // replays the stored result instead of measuring the same tree twice.
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  if (run.ui?.head === head && run.final) {
    log('UI check already ran on this commit; reusing the stored result.');
    console.log(JSON.stringify({ ui: run.ui, final: run.final.scores, reused: true }, null, 2));
    process.exit(0);
  }
  const base = wd('shots', 'baseline');
  const final = wd('shots', 'final');
  const shotsFor = (pages) => pages.flatMap(p => WIDTHS.map(w => ({ page: p, width: w, name: shotName(p, w) })))
    .filter(s => existsSync(join(base, s.name)));
  for (let round = 0; round < 20; round++) {
    const commits = kept(['kept']);
    const touched = commits.flatMap(c => c.files.map(routeOfFile));
    const pages = uiPages(run.baseline.sample, touched);
    const shots = shotsFor(pages);
    log(`UI check round ${round + 1}: ${shots.length} screenshots of ${pages.join(', ')}`);
    const res = await previewed('The UI check', async (url) => {
      await capture(url, pages, final, { hideSelectors: cfg.hideSelectors });
      mkdirSync(wd('shots', 'diff'), { recursive: true });
      const results = shots.map(s => ({ ...s, ratio: diffImages(join(base, s.name), join(final, s.name), wd('shots', 'diff', s.name)) }));
      const changed = results.filter(r => uiVerdict(r.ratio, cfg.uiThreshold).changed);
      if (changed.length) return { results, changed };
      log('UI unchanged. Final Lighthouse + checks on the same preview…');
      return { results, changed, scores: await measure(url, { runs: cfg.runs }), checks: await checksSure(url) };
    });
    if (!res.changed.length) {
      run.ui = { head: git(['rev-parse', 'HEAD']).stdout.trim(), pages, missing: pages.filter(p => !shotsFor([p]).length), threshold: cfg.uiThreshold, results: res.results.map(({ name, page, width, ratio }) => ({ name, page, width, ratio })) };
      run.final = { scores: pick(res.scores), checks: res.checks.checks, at: new Date().toISOString() };
      writeJson(wd('proof', 'final-scores.json'), res.scores);
      writeJson(wd('proof', 'final-checks.json'), res.checks);
      save();
      break;
    }
    const target = res.changed[0];
    // ponytail: bisect trusts that the Baseline capture is reproducible; a page that differs with no
    // Fix applied is nondeterministic (carousel, date, ad) and needs a hideSelectors entry, not an undo.
    if (!commits.length) throw new Error(`${target.name} differs from the Baseline with no Fix applied: add its changing elements to hideSelectors in siteproof.config.json`);
    log(`${target.name} differs by ${(target.ratio * 100).toFixed(2)}%; bisecting ${commits.length} commits…`);
    const idx = commits.length === 1 ? 0 : await bisect(commits, (n) => atRef(commits[n - 1].sha, () => previewed('A bisect step', async (url) => {
      const dir = wd('shots', `bisect-${n}`);
      await capture(url, [target.page], dir, { hideSelectors: cfg.hideSelectors });
      return uiVerdict(diffImages(join(base, target.name), join(dir, target.name)), cfg.uiThreshold).changed;
    })));
    const culprit = commits[idx];
    const keep = wd('ui', slug(culprit.key));
    mkdirSync(keep, { recursive: true });
    const images = {};
    for (const r of res.changed) {
      const n = r.name.replace('.png', '');
      copyFileSync(join(base, r.name), join(keep, `${n}-before.png`));
      copyFileSync(join(final, r.name), join(keep, `${n}-after.png`));
      copyFileSync(wd('shots', 'diff', r.name), join(keep, `${n}-diff.png`));
      images[`${r.page} @${r.width}px (${(r.ratio * 100).toFixed(2)}%)`] = { before: join(keep, `${n}-before.png`), after: join(keep, `${n}-after.png`), diff: join(keep, `${n}-diff.png`) };
    }
    undo(culprit.key, { status: 'changes-ui', detail: `${target.page} at ${target.width}px changed ${(target.ratio * 100).toFixed(2)}% of pixels (limit ${(cfg.uiThreshold * 100).toFixed(1)}%)`, images });
  }
  console.log(JSON.stringify({ ui: run.ui, final: run.final?.scores }, null, 2));
} else if (cmd === 'status') {
  for (const f of Object.values(run.fixes)) console.log(`${f.status.padEnd(13)} ${f.key}  ${f.result ?? f.detail ?? ''}`);
} else {
  console.error('usage: proof.mjs baseline | build <key> | undo <key> --reason r | speed <key> | checks | ui | status');
  process.exit(64);
}
