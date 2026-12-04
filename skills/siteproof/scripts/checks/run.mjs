#!/usr/bin/env node
// Run SEO + GEO checks against a URL. Prints JSON keyed by check ID. Each check has a `state`: pass, fail,
// or inconclusive (siteproof couldn't measure it: the reason is in `inconclusive`; it never counts as a pass).
//   node run.mjs <url> [--only id,id] [--area seo|geo] [--site-origin https://prod.example] [--pages 15]
//                [--sample /,/about] [--out file.json]
// Exit 2 (after printing and writing the results) when the homepage doesn't answer 200: nothing measured
// on such a site can be trusted, e.g. a WAF or bot challenge answering in its place.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createContext, inconclusive, why } from './lib.mjs';
import { seoChecks } from './seo.mjs';
import { geoChecks } from './geo.mjs';

export const ALL_CHECKS = [...seoChecks, ...geoChecks];

const pathOf = (u) => { const x = new URL(u); return x.pathname + x.search; };

/**
 * sample: fixed page paths to check (Proof passes the Baseline's sample); without it, pages are
 * discovered (homepage + sitemap + homepage links, at most `pages`). The result's `pages` are the
 * sampled pages that answered 200; with a sample, `unsampled` lists pages discovery finds now that the
 * sample doesn't have (information only: they were never judged).
 */
export async function runChecks(url, { only, area, siteOrigin, pages = 15, sample } = {}) {
  const ctx = await createContext(url, { siteOrigin, maxPages: pages, sample });
  const checks = {};
  try {
    for (const c of ALL_CHECKS) {
      if (only && !only.includes(c.id)) continue;
      if (area && !c.id.startsWith(area + '.')) continue;
      try {
        checks[c.id] = { title: c.title, ...(await c.run(ctx)) };
      } catch (e) {
        checks[c.id] = { title: c.title, ...inconclusive(`check crashed: ${e.message}`) };
      }
    }
    const ok = [];
    for (const u of await ctx.pages()) if ((await ctx.snapshot(u, false)).status === 200) ok.push(pathOf(u));
    const home = await ctx.snapshot(ctx.origin + '/', false);
    const res = { url, at: new Date().toISOString(), pages: ok, checks };
    if (home.status !== 200) res.error = `homepage answered ${why(home.status, home.error)}`;
    if (sample) {
      const found = (await ctx.discover()).map(pathOf);
      res.unsampled = found.filter(p => !sample.includes(p));
    }
    return res;
  } finally {
    await ctx.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { only: { type: 'string' }, area: { type: 'string' }, 'site-origin': { type: 'string' }, pages: { type: 'string' }, sample: { type: 'string' }, out: { type: 'string' } },
  });
  if (!positionals[0]) { console.error('usage: run.mjs <url> [--only ids] [--area seo|geo] [--site-origin url] [--pages n] [--sample /,/about] [--out file]'); process.exit(64); }
  const res = await runChecks(positionals[0], {
    only: values.only?.split(','), area: values.area, siteOrigin: values['site-origin'], pages: Number(values.pages ?? 15),
    sample: values.sample?.split(','),
  });
  const json = JSON.stringify(res, null, 2);
  if (values.out) { mkdirSync(dirname(values.out), { recursive: true }); writeFileSync(values.out, json); }
  console.log(json);
  const unsure = Object.keys(res.checks).filter(id => res.checks[id].state === 'inconclusive');
  if (unsure.length) console.error(`[siteproof] could not measure ${unsure.length} check(s): ${unsure.map(id => `${id} (${res.checks[id].inconclusive})`).join('; ')}`);
  if (res.error) {
    console.error(`[siteproof] ${res.error}: siteproof could not audit this site, so no result above is a clean bill of health. A WAF or bot challenge (Cloudflare Bot Fight Mode, "Just a moment…") is the usual cause: allow siteproof through, or audit a URL that answers 200.`);
    process.exit(2);
  }
}
