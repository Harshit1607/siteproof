// Pure helpers for Deferred Fix issues: stable key comments, the deferred-fix checklist, dedup and ticking.
//
// siteproof files every Deferred Fix in ONE issue that it keeps as a living checklist: each problem is a
// task-list line carrying its key (`- [ ] **SEO** · Add a sitemap · `seo:sitemap` <!-- siteproof:seo:sitemap -->`)
// plus a details section below. Every fix run rewrites the body with every problem still tracked (never
// only a comment: dedup and ticking read the body); an audit ticks the problems it no longer finds; the
// issue is closed once every box is ticked. A PR refers to it (`Refs #N`) and never closes it.
import { fmt } from './decide.mjs';

// Reasons a Fix left the run. `covered` never becomes an issue: another Fix in the same PR already did it.
export const REASONS = ['deferred', 'failed-proof', 'broke-build', 'changes-ui', 'content', 'covered'];
const KEY = '(?:seo|geo|speed):[a-z0-9][a-z0-9.-]*';
const COMMENT_RE = new RegExp(`<!--\\s*siteproof:(${KEY})\\s*-->`, 'g');
const ENTRY_RE = new RegExp(`^- \\[([ xX])\\] (.*?)<!--\\s*siteproof:(${KEY})\\s*-->(.*)$`);
const SECTION_RE = new RegExp(`<!--\\s*siteproof-section:(${KEY})\\s*-->`, 'g');
export const CHECKLIST_MARK = '<!-- siteproof:deferred-fixes -->';
const FOOTER = '_Filed by siteproof.';

export const keyComment = (key) => `<!-- siteproof:${key} -->`;
/** Every Fix key the body tracks, ticked or not, in order. */
export function keysOf(body = '') {
  return [...new Set([...body.matchAll(COMMENT_RE)].map(m => m[1]))];
}
export const keyOf = (body = '') => keysOf(body)[0] ?? null;

// Each key-comment-led section of a body: the checklist's `siteproof-section` markers, or, in bodies
// siteproof wrote before the checklist, the key comments themselves. Returns Map(key → markdown).
function sectionsOf(body) {
  const marks = [...body.matchAll(SECTION_RE)].map(m => ({ key: m[1], at: m.index, from: m.index + m[0].length }));
  if (!marks.length) {
    for (const m of body.matchAll(COMMENT_RE)) {
      const lineStart = body.lastIndexOf('\n', m.index) + 1;
      if (!/^- \[[ xX]\] /.test(body.slice(lineStart, m.index))) marks.push({ key: m[1], at: m.index, from: m.index + m[0].length });
    }
  }
  const out = new Map();
  marks.forEach((mk, i) => {
    let text = body.slice(mk.from, i + 1 < marks.length ? marks[i + 1].at : body.length);
    const footer = text.indexOf(FOOTER);
    if (footer >= 0) text = text.slice(0, footer);
    text = text.trim().replace(/(\n\s*---\s*)+$/, '').trim();
    if (!out.has(mk.key)) out.set(mk.key, text);
  });
  return out;
}

const labelFrom = (section, key) => {
  const h = section?.match(/^### (SEO|GEO|Speed): (.+)$/m) ?? section?.match(/^\*\*(SEO|GEO|Speed)\*\* · (.+)$/m);
  return h ? `**${h[1]}** · ${h[2].trim()} · \`${key}\`` : `\`${key}\``;
};

/**
 * The problems an issue body tracks: [{key, done, label, note, section}] in order. Bodies from before the
 * checklist have no boxes: every key in them counts as open.
 */
export function issueEntries(body = '') {
  const entries = new Map();
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(ENTRY_RE);
    if (m && !entries.has(m[3])) entries.set(m[3], { key: m[3], done: m[1] !== ' ', label: m[2].trim(), note: m[4].trim() });
  }
  for (const [key, section] of sectionsOf(body)) {
    if (!entries.has(key)) entries.set(key, { key, done: false, label: labelFrom(section, key), note: '' });
    entries.get(key).section = section;
  }
  for (const key of keysOf(body)) if (!entries.has(key)) entries.set(key, { key, done: false, label: `\`${key}\``, note: '' });
  return [...entries.values()];
}
/** Keys whose box isn't ticked: the problems still open. */
export const openKeysOf = (body = '') => issueEntries(body).filter(e => !e.done).map(e => e.key);

const isOpen = (i) => (i.state ?? 'OPEN').toUpperCase() === 'OPEN';

// issues: [{number, body, state}] from `gh issue list --json number,body,state`. Returns {key: number} of
// problems still open (unticked) in open issues; the first issue wins.
export function openIssueKeys(issues) {
  const out = {};
  for (const i of issues) {
    if (!isOpen(i)) continue;
    for (const k of openKeysOf(i.body)) {
      if (!(k in out)) out[k] = i.number;
    }
  }
  return out;
}

// Open siteproof issues none of whose open problems appear in the current audit (all ticked, or all gone).
export function staleIssues(issues, currentKeys) {
  const keep = new Set(currentKeys);
  return issues.filter(i => isOpen(i) && keysOf(i.body).length > 0 && openKeysOf(i.body).every(k => !keep.has(k)));
}

/** The open deferred-fix checklist issue to keep updating: one already tracking any of `keys`, else the oldest. */
export function checklistIssue(issues, keys = []) {
  const lists = issues.filter(i => isOpen(i) && (i.body?.includes(CHECKLIST_MARK) || /^\[siteproof\] Deferred fixes\b/.test(i.title ?? '')))
    .sort((a, b) => a.number - b.number);
  return lists.find(i => keysOf(i.body).some(k => keys.includes(k))) ?? lists[0] ?? null;
}

const REASON_TEXT = {
  'deferred': 'Left out of the siteproof run by choice (unticked in the Plan).',
  'failed-proof': 'Applied, but its Proof failed, so it was undone.',
  'broke-build': 'Applied, but it broke the build and one repair attempt did not fix it, so it was undone.',
  'changes-ui': 'Applied, but the screenshot comparison showed a visible UI change, so it was undone.',
  'content': 'Content change: siteproof only suggests these and never applies them, to protect the brand voice.',
  'covered': 'Another Fix in the same run already made this change, so there was nothing left to do.',
};

/**
 * fix: a Plan Fix. outcome: {reason, detail?, numbers?, log?, images?}. images: {before, after, diff} URLs.
 * Returns {title, body, labels}.
 */
export function issueFor(fix, outcome) {
  if (!REASONS.includes(outcome.reason)) throw new Error(`unknown reason ${outcome.reason}`);
  const lines = [
    keyComment(fix.key), '',
    `**${fix.area}** · ${fix.title}`, '',
    `**Why:** ${fix.why}`, '',
    `**Status:** ${REASON_TEXT[outcome.reason]}`, '',
    `Impact ${fix.impact} · effort ${fix.effort} · confidence ${fix.confidence} · risk ${fix.risk}` +
      (fix.targetMetric ? ` · target ${fix.targetMetric}` : ''),
  ];
  if (fix.checkIds?.length) lines.push('', `Proving checks: ${fix.checkIds.map(c => `\`${c}\``).join(', ')}`);
  if (fix.detail) lines.push('', fix.detail);
  if (outcome.detail) lines.push('', `**Result:** ${outcome.detail}`);
  if (outcome.numbers) lines.push('', numbersTable(outcome.numbers));
  if (outcome.log) lines.push('', '<details><summary>Build log</summary>', '', '```', outcome.log.slice(-6000), '```', '</details>');
  if (outcome.images) {
    for (const [page, im] of Object.entries(outcome.images)) {
      lines.push('', `**${page}**`, '', '| Before | After | Diff |', '|---|---|---|', `| ![](${im.before}) | ![](${im.after}) | ![](${im.diff}) |`);
    }
  }
  lines.push('', '_Filed by siteproof. Run the siteproof audit again to pick it up; it will be closed automatically once the problem is gone._');
  return {
    title: `[siteproof] ${fix.area}: ${fix.title}`,
    body: lines.join('\n'),
    labels: ['siteproof', fix.area.toLowerCase(), outcome.reason],
  };
}

/** The details section for one problem (markdown, without its marker). */
export function sectionFor(fix, outcome, { date } = {}) {
  if (!REASONS.includes(outcome.reason)) throw new Error(`unknown reason ${outcome.reason}`);
  const lines = [
    `### ${fix.area}: ${fix.title}`, '',
    `**Why:** ${fix.why}`, '',
    `**Status:** ${REASON_TEXT[outcome.reason]}${date ? ` (siteproof run of ${date})` : ''}`, '',
    `Impact ${fix.impact} · effort ${fix.effort} · confidence ${fix.confidence} · risk ${fix.risk}` +
      (fix.targetMetric ? ` · target ${fix.targetMetric}` : ''),
  ];
  if (fix.checkIds?.length) lines.push('', `Proving checks: ${fix.checkIds.map(c => `\`${c}\``).join(', ')}`);
  if (fix.detail) lines.push('', fix.detail);
  if (outcome.detail) lines.push('', `**Result:** ${outcome.detail}`);
  if (outcome.numbers) lines.push('', numbersTable(outcome.numbers));
  if (outcome.log) lines.push('', '<details><summary>Build log</summary>', '', '```', outcome.log.slice(-6000), '```', '</details>');
  if (outcome.images) {
    for (const [page, im] of Object.entries(outcome.images)) {
      lines.push('', `**${page}**`, '', '| Before | After | Diff |', '|---|---|---|', `| ![](${im.before}) | ![](${im.after}) | ![](${im.diff}) |`);
    }
  }
  return lines.join('\n');
}

const entryFor = ({ fix, outcome }, date) => ({
  key: fix.key, done: false, label: `**${fix.area}** · ${fix.title} · \`${fix.key}\``, note: '', section: sectionFor(fix, outcome, { date }),
});

// GitHub refuses issue bodies over 65536 characters, and the body now carries every tracked problem.
export const BODY_LIMIT = 60000;
const LOG_RE = /<details><summary>Build log<\/summary>[\s\S]*?<\/details>/g;
const shrinkers = [
  (s) => s.replace(LOG_RE, '_(build log trimmed to fit the issue; the run\'s `siteproof/logs/` has it)_'),
  (s) => (s.length > 1500 ? `${s.slice(0, 1500).trimEnd()}\n\n_(details trimmed to fit the issue)_` : s),
  (s) => s.split('\n')[0],
];

/** entries ([{key, done, label, note, section}]) → the checklist issue's {title, body}, at most BODY_LIMIT long. */
export function renderChecklist(entries, limit = BODY_LIMIT) {
  let out = renderUnbounded(entries);
  // Too long: shrink details, ticked problems' first, until it fits. The checklist itself always stays whole.
  const order = [...entries.filter(e => e.done), ...entries.filter(e => !e.done)];
  for (const shrink of shrinkers) {
    for (const e of order) {
      if (out.body.length <= limit) return out;
      if (e.section) { e.section = shrink(e.section); out = renderUnbounded(entries); }
    }
  }
  return out;
}

function renderUnbounded(entries) {
  const open = entries.filter(e => !e.done).length;
  const L = [
    CHECKLIST_MARK,
    'Every problem siteproof found but did not ship, kept up to date by siteproof. Each one is ticked when a later siteproof audit no longer finds it, and this issue is closed once every box is ticked. To have siteproof fix one, leave it ticked in the next siteproof Plan.', '',
    ...entries.map(e => `- [${e.done ? 'x' : ' '}] ${e.label} ${keyComment(e.key)}${e.note ? ` ${e.note}` : ''}`),
  ];
  for (const e of entries) if (e.section) L.push('', '---', '', `<!-- siteproof-section:${e.key} -->`, e.section);
  L.push('', '---', '', `${FOOTER} siteproof rewrites this description on every run; comments are only notes._`);
  return { title: `[siteproof] Deferred fixes (${open} ${open === 1 ? 'problem' : 'problems'})`, body: L.join('\n') };
}

const labelsFor = (items) => ['siteproof', ...new Set(items.map(i => i.fix.area.toLowerCase())), ...new Set(items.map(i => i.outcome.reason))];

/**
 * items: [{ fix, outcome }]. outcome: {reason, detail?, numbers?, log?, images?}.
 * Returns the deferred-fix checklist issue {title, body, labels} containing every problem.
 */
export function combinedIssueFor(items, { date } = {}) {
  if (!items.length) throw new Error('no items for combined issue');
  return { ...renderChecklist(items.map(i => entryFor(i, date))), labels: labelsFor(items) };
}

/**
 * The existing checklist body with this run's items merged in: every problem it already tracks stays
 * (ticked or not); this run's problems are added, or replace their earlier details and are unticked again.
 * Returns {title, body, labels, added, updated}.
 */
export function mergeIssue(body, items, { date } = {}) {
  const entries = issueEntries(body);
  const at = new Map(entries.map((e, i) => [e.key, i]));
  const added = [], updated = [];
  for (const item of items) {
    const e = entryFor(item, date);
    if (at.has(e.key)) { entries[at.get(e.key)] = e; updated.push(e.key); } else { at.set(e.key, entries.length); entries.push(e); added.push(e.key); }
  }
  return { ...renderChecklist(entries), labels: labelsFor(items), added, updated };
}

/**
 * Tick every open problem the current audit no longer finds. Returns {body, title, ticked}; body is the
 * input unchanged when nothing was ticked.
 */
export function tickGone(body, currentKeys, { date } = {}) {
  const keep = new Set(currentKeys);
  const entries = issueEntries(body);
  const ticked = [];
  for (const e of entries) {
    if (e.done || keep.has(e.key)) continue;
    e.done = true;
    e.note = `· no longer found by the siteproof audit${date ? ` of ${date}` : ''}`;
    ticked.push(e.key);
  }
  return ticked.length ? { ...renderChecklist(entries), ticked } : { body, title: null, ticked };
}

// numbers: {before: {mobile, desktop}, after: {mobile, desktop}}
export function numbersTable({ before, after }) {
  const rows = [];
  for (const d of ['mobile', 'desktop']) {
    for (const m of ['lcp', 'tbt', 'cls', 'bytes']) {
      if (before?.[d]?.[m] === undefined) continue;
      rows.push(`| ${d} | ${m.toUpperCase()} | ${fmt(m, before[d][m])} | ${fmt(m, after[d][m])} |`);
    }
  }
  return ['| Device | Metric | Before | After |', '|---|---|---|---|', ...rows].join('\n');
}

/**
 * A Fix can be dropped (unapplied, or undone) and yet its problem is gone, because another Fix in the
 * same run made the same change — `next/image` adds the alt the SEO Fix was for. Filing an issue for
 * it would be a false positive, so a dropped Fix whose proving checks all pass in the final run is
 * marked `covered` instead. Speed Fixes have no checks and are never reclassified.
 * Mutates nothing: returns { [key]: 'covered' } for the callers to apply.
 */
export function coveredByOthers(fixes, runFixes, finalChecks = {}) {
  const out = {};
  for (const f of fixes) {
    const status = runFixes[f.key]?.status;
    if (!['deferred', 'failed-proof'].includes(status) || f.content) continue;
    if (!f.checkIds?.length) continue;
    if (f.checkIds.every(id => finalChecks[id]?.pass)) out[f.key] = 'covered';
  }
  return out;
}
