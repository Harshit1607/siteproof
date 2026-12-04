#!/usr/bin/env node
// GitHub side of siteproof. Run from the target project's root. Without a GitHub remote (or with
// --dry-run) nothing is sent: issue and PR bodies are written to siteproof/ instead.
//   node ship.mjs keys                 open problems in siteproof issues → {key: number} (for the planner)
//   node ship.mjs sync                 audit time: mark fixes.json rows that match open issues; tick problems the
//                                      audit no longer finds; close an issue once every box is ticked (neither
//                                      when any audit check was inconclusive)
//   node ship.mjs issues [--dry-run]   keep every Deferred Fix in the single deferred-fix checklist issue (body rewritten)
//   node ship.mjs pr [--dry-run]       render the PR body, push the branch, open one PR against main
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { relative, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { wd, readJson, writeJson, git, currentBranch, auditChecks } from './lib/project.mjs';
import { gh, ghBlocker, listSiteproofIssues, ensureLabels } from './lib/gh.mjs';
import { openIssueKeys, combinedIssueFor, mergeIssue, tickGone, checklistIssue, keysOf, openKeysOf, coveredByOthers } from './lib/issues.mjs';
import { renderPrBody, prTitle } from './lib/prbody.mjs';
import { unselected } from './lib/plan.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'dry-run': { type: 'boolean' } } });
const cmd = positionals[0];
const blocker = values['dry-run'] ? '--dry-run' : ghBlocker();
const fixesFile = wd('fixes.json');
const loadFixes = () => { const f = readJson(fixesFile); return Array.isArray(f) ? f : f.fixes; };
const say = (m) => console.error(`[siteproof] ${m}`);

// Upload images to an orphan `siteproof-assets` branch without touching the working tree; return URLs.
// Dry run: return paths relative to the project so the local markdown still renders.
function publishImages(files, dir, relTo = wd()) {
  if (!files.length) return {};
  if (blocker) return Object.fromEntries(files.map(f => [f, relative(relTo, f).replace(/\\/g, '/')]));
  const repo = gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim();
  const branch = 'siteproof-assets';
  git(['fetch', 'origin', branch]);
  const parent = git(['rev-parse', '--verify', '--quiet', `origin/${branch}`]).stdout.trim();
  const entries = files.map((f, i) => `100644 blob ${git(['hash-object', '-w', f]).stdout.trim()}\t${String(i).padStart(3, '0')}-${basename(f)}`);
  const subTree = mktree(entries.join('\n') + '\n');
  const existing = parent ? git(['ls-tree', `${parent}^{tree}`]).stdout.trim().split('\n').filter(l => l && !l.endsWith(`\t${dir}`)) : [];
  const root = mktree([...existing, `040000 tree ${subTree}\t${dir}`].join('\n') + '\n');
  const commit = git(['commit-tree', root, ...(parent ? ['-p', parent] : []), '-m', `siteproof assets ${dir}`]).stdout.trim();
  const push = git(['push', 'origin', `${commit}:refs/heads/${branch}`]);
  if (push.code !== 0) throw new Error(`could not push screenshots: ${push.out}`);
  return Object.fromEntries(files.map((f, i) => [f, `https://github.com/${repo}/blob/${branch}/${dir}/${String(i).padStart(3, '0')}-${basename(f)}?raw=true`]));
}

function mktree(input) {
  const r = spawnSync('git', ['mktree'], { input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git mktree failed: ${r.stderr}`);
  return r.stdout.trim();
}

if (cmd === 'keys') {
  if (blocker) { console.log('{}'); say(`GitHub skipped: ${blocker}`); process.exit(0); }
  console.log(JSON.stringify(openIssueKeys(listSiteproofIssues('open')), null, 2));
} else if (cmd === 'sync') {
  const raw = readJson(fixesFile);
  const fixes = loadFixes();
  if (blocker) { say(`GitHub skipped (${blocker}): no issue matching or ticking this time.`); process.exit(0); }
  const open = listSiteproofIssues('open');
  const keys = openIssueKeys(open);
  for (const f of fixes) { if (keys[f.key]) f.issue = keys[f.key]; else delete f.issue; }
  writeJson(fixesFile, Array.isArray(raw) ? fixes : { ...raw, fixes });
  // Tick each tracked problem this audit no longer finds; close an issue only once nothing in it is open.
  const date = new Date().toISOString().slice(0, 10);
  const current = fixes.map(f => f.key);
  const ticked = {}, closed = [];
  // A key missing from fixes.json may only mean the audit couldn't measure it, so any inconclusive check
  // stops all ticking. ponytail: all-or-nothing; a key → proving-checks mapping kept in the issue would
  // let the measured keys tick.
  const checks = auditChecks() ?? {};
  const unsure = Object.keys(checks).filter(id => checks[id]?.state === 'inconclusive');
  if (unsure.length) say(`could not measure ${unsure.join(', ')}: no tracked problem is ticked or closed this time.`);
  mkdirSync(wd('issues'), { recursive: true });
  for (const i of open) {
    if (!keysOf(i.body).length) continue; // not a siteproof-tracked issue
    if (unsure.length) {
      if (openKeysOf(i.body).length) gh(['issue', 'comment', String(i.number), '--body', `siteproof re-audited the site on ${date} but could not measure \`${unsure.join('`, `')}\`, so no problem in this issue was ticked this time.`]);
      continue;
    }
    const t = tickGone(i.body, current, { date });
    if (t.ticked.length) {
      ticked[i.number] = t.ticked;
      const file = wd('issues', `issue-${i.number}.md`);
      writeFileSync(file, t.body);
      gh(['issue', 'edit', String(i.number), '--body-file', file, ...(/^\[siteproof\] Deferred fixes\b/.test(i.title ?? '') ? ['--title', t.title] : [])]);
    }
    if (openKeysOf(t.body).length) continue;
    const all = keysOf(i.body);
    gh(['issue', 'comment', String(i.number), '--body', `siteproof re-audited the site on ${date} and no longer finds any of the problems in this issue (\`${all.join(', ')}\`). Closing.`]);
    gh(['issue', 'close', String(i.number), '--reason', 'completed']);
    closed.push(i.number);
  }
  console.log(JSON.stringify({ matched: Object.fromEntries(fixes.filter(f => f.issue).map(f => [f.key, f.issue])), ticked, closedStale: closed, ...(unsure.length ? { tickingSkipped: { inconclusive: unsure } } : {}) }, null, 2));
} else if (cmd === 'issues') {
  const run = readJson(wd('run.json'));
  const fixes = loadFixes();
  // Unticked rows become `deferred`; content suggestions `content`; the rest carry their proof outcome.
  for (const f of unselected(readFileSync(wd('plan.md'), 'utf8'), fixes)) run.fixes[f.key] ??= { key: f.key, status: 'deferred', area: f.area };
  // A dropped Fix whose checks all pass in the end was done by another Fix: mark it, don't file it.
  for (const [k, status] of Object.entries(coveredByOthers(fixes, run.fixes, run.final?.checks))) {
    run.fixes[k] = { ...run.fixes[k], status, detail: run.fixes[k].detail ?? 'another Fix in this run already made this change' };
  }
  writeJson(wd('run.json'), run);
  // `covered` is deliberately absent: another Fix already made that change, so there is nothing to track.
  const deferred = fixes.filter(f => f.content || ['deferred', 'failed-proof', 'broke-build', 'changes-ui'].includes(run.fixes[f.key]?.status));
  const open = blocker ? [] : listSiteproofIssues('open');
  const existing = openIssueKeys(open);
  const filed = {};
  mkdirSync(wd('issues'), { recursive: true });
  if (deferred.length === 0) {
    run.filed = filed;
    writeJson(wd('run.json'), run);
    if (blocker) say(`GitHub skipped (${blocker}): no deferred fixes to file`);
    console.log(JSON.stringify({ filed, dryRun: !!blocker }, null, 2));
    process.exit(0);
  }

  if (!blocker) ensureLabels(['siteproof', 'seo', 'geo', 'speed', 'deferred', 'failed-proof', 'broke-build', 'changes-ui', 'content']);
  // One open checklist issue tracks every Deferred Fix. A problem an older per-Fix issue already tracks
  // stays there, so no problem is tracked twice.
  const target = blocker ? null : checklistIssue(open, deferred.map(f => f.key));
  const elsewhere = deferred.filter(f => existing[f.key] && existing[f.key] !== target?.number);
  for (const f of elsewhere) filed[f.key] = existing[f.key];
  const items = [];
  for (const f of deferred.filter(f => !elsewhere.includes(f))) {
    const o = run.fixes[f.key] ?? {};
    const imgFiles = Object.values(o.images ?? {}).flatMap(im => [im.before, im.after, im.diff]).filter(p => p && existsSync(p));
    const urls = publishImages(imgFiles, `${run.date}/${f.key.replace(/[^a-z0-9.-]+/gi, '_')}`, wd('issues'));
    const images = o.images && Object.fromEntries(Object.entries(o.images).map(([k, im]) => [k, { before: urls[im.before], after: urls[im.after], diff: urls[im.diff] }]));
    items.push({
      fix: f,
      outcome: { reason: f.content ? 'content' : o.status, detail: o.detail, numbers: o.numbers, log: o.log, images },
    });
  }
  const file = wd('issues', 'deferred-fixes.md');
  if (items.length) {
    // An update rewrites the whole body: the keys in it are what dedup and ticking read, so a problem
    // mentioned only in a comment would be invisible to every later run.
    const issue = target ? mergeIssue(target.body, items, { date: run.date }) : combinedIssueFor(items, { date: run.date });
    writeFileSync(file, `# ${issue.title}\n\nlabels: ${issue.labels.join(', ')}\n\n${issue.body}\n`);
    if (blocker) {
      for (const { fix } of items) filed[fix.key] = null;
      say(`GitHub skipped (${blocker}): 1 issue body written to ${file}`);
    } else if (target) {
      writeFileSync(file, issue.body);
      gh(['issue', 'edit', String(target.number), '--title', issue.title, '--body-file', file, '--add-label', issue.labels.join(',')]);
      gh(['issue', 'comment', String(target.number), '--body', `siteproof run ${run.date} updated this checklist: ${issue.added.length} new, ${issue.updated.length} updated, ${openKeysOf(issue.body).length} open in total.`]);
      for (const { fix } of items) filed[fix.key] = target.number;
    } else {
      writeFileSync(file, issue.body);
      const url = gh(['issue', 'create', '--title', issue.title, '--body-file', file, ...issue.labels.flatMap(l => ['--label', l])]).trim();
      const n = Number(url.match(/(\d+)\s*$/)?.[1]);
      for (const { fix } of items) filed[fix.key] = n;
    }
  }
  run.filed = filed;
  writeJson(wd('run.json'), run);
  console.log(JSON.stringify({ filed, dryRun: !!blocker }, null, 2));
} else if (cmd === 'pr') {
  const run = readJson(wd('run.json'));
  const fixes = loadFixes();
  if (currentBranch() !== run.branch) throw new Error(`expected to be on ${run.branch}, on ${currentBranch()}`);
  const prod = readJson(wd('audit', 'prod-scores.json'), null);
  const prodChecks = auditChecks();
  const shotFiles = (run.ui?.results ?? []).flatMap(r => [wd('shots', 'baseline', r.name), wd('shots', 'final', r.name)]).filter(existsSync);
  const urls = publishImages(shotFiles, `${run.date}/ui`);
  const shots = Object.fromEntries((run.ui?.results ?? []).map(r => [r.name, { before: urls[wd('shots', 'baseline', r.name)], after: urls[wd('shots', 'final', r.name)] }]));
  const body = renderPrBody({ run: { ...run, runs: readJson(wd('proof', 'baseline-scores.json'), {}).runs }, fixes, prod, prodChecks, filed: run.filed ?? {}, shots });
  const bodyFile = wd('pr-body.md');
  writeFileSync(bodyFile, body);
  const title = prTitle(run, fixes);
  if (blocker) {
    say(`GitHub skipped (${blocker}). PR title: "${title}". Body: ${bodyFile}`);
    console.log(JSON.stringify({ dryRun: true, title, body: bodyFile }, null, 2));
    process.exit(0);
  }
  const push = git(['push', '-u', 'origin', run.branch]); // never --force
  if (push.code !== 0) throw new Error(`git push failed:\n${push.out}`);
  const url = gh(['pr', 'create', '--base', run.baseBranch, '--head', run.branch, '--title', title, '--body-file', bodyFile]).trim();
  run.pr = url;
  writeJson(wd('run.json'), run);
  console.log(JSON.stringify({ pr: url, title }, null, 2));
} else {
  console.error('usage: ship.mjs keys | sync | issues [--dry-run] | pr [--dry-run]');
  process.exit(64);
}
