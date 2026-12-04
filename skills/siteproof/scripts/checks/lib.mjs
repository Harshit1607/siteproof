// Shared page access for the checks. One Chromium, JS on and JS off contexts, snapshots cached per URL.
import { chromium } from 'playwright';
import { withTimeout } from '../lib/proc.mjs';

// A real browser's UA: bot protection that challenges unknown clients would otherwise answer every
// request with a 403 page, and the checks would measure the challenge instead of the site.
export const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36 siteproof/0.2';
const FETCH_TIMEOUT = 20000;
const NAV_TIMEOUT = 45000;
const IDLE_WAIT = 5000; // how long a JS-on snapshot waits for the network to go quiet after `load`
const SNAPSHOT_BUDGET = 90000; // a page whose scripts never yield must not hang the checks

// Check results have three states. `inconclusive` means siteproof couldn't look (the page didn't load,
// a bot wall answered, the check crashed); it never counts as a pass, and never as a regression either.
export const PASS = 'pass', FAIL = 'fail', INCONCLUSIVE = 'inconclusive';

/** HTTP outcomes that say "couldn't look", not "the site is broken": no answer, auth/bot walls, rate limits, outages. */
export const unmeasured = (status) => !status || [401, 403, 407, 429, 503].includes(status) || (status >= 520 && status <= 530);
export const why = (status, error) => (status ? `HTTP ${status}` : `no answer${error ? ` (${String(error).split('\n')[0].slice(0, 160)})` : ''}`);

/**
 * failures: problems found. unknown: [{url, detail}] for what couldn't be looked at. A measured failure
 * fails the check whatever else happened; otherwise anything unmeasured makes it inconclusive.
 */
export function verdict(failures, unknown = [], extra = {}) {
  if (failures.length) return { state: FAIL, pass: false, failures, ...(unknown.length ? { unmeasured: unknown } : {}), ...extra };
  if (unknown.length) {
    const list = unknown.slice(0, 3).map(u => `${u.url} (${u.detail})`).join(', ');
    return { state: INCONCLUSIVE, pass: false, failures: [], inconclusive: `could not check ${list}${unknown.length > 3 ? ` and ${unknown.length - 3} more` : ''}`, unmeasured: unknown, ...extra };
  }
  return { state: PASS, pass: true, failures: [], ...extra };
}

/**
 * Whether a sampled page can be judged: true, or it goes into `failures` / `unknown` / nowhere.
 * Discovery found a broken page: seo.broken-links reports it. Proof pins the Baseline's pages, which all
 * answered 200 then, so one that doesn't now was broken by the change.
 */
export function judgeable(ctx, url, s, failures, unknown) {
  if (s.status === 200) return true;
  if (unmeasured(s.status)) unknown.push({ url: new URL(url).pathname, detail: why(s.status, s.error) });
  else if (ctx.sampled) failures.push({ url: new URL(url).pathname, detail: `HTTP ${s.status} (answered 200 on the Baseline)` });
  return false;
}

/** A check that couldn't run at all. */
export const inconclusive = (reason, extra = {}) => ({ state: INCONCLUSIVE, pass: false, failures: [], inconclusive: reason, ...extra });

// What crawlers (JS off) or browsers (JS on) get from one page.
async function look(page, url, js) {
  // Never wait for strict network idle: analytics beacons, chat widgets and websockets keep many pages
  // busy forever. `load`, then a bounded wait for things to settle.
  const resp = await page.goto(url, { waitUntil: js ? 'load' : 'domcontentloaded', timeout: NAV_TIMEOUT });
  if (js) {
    await page.waitForLoadState('networkidle', { timeout: IDLE_WAIT }).catch(() => {});
    await page.waitForTimeout(500);
  }
  const facts = await page.evaluate(() => {
    const meta = (sel) => document.querySelector(sel)?.getAttribute('content')?.trim() ?? null;
    const text = (document.body?.innerText ?? '').trim();
    return {
      title: document.querySelector('head > title, title')?.textContent?.trim() ?? null,
      description: meta('meta[name="description"]'),
      robots: meta('meta[name="robots"]'),
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null,
      og: {
        title: meta('meta[property="og:title"]'),
        description: meta('meta[property="og:description"]'),
        image: meta('meta[property="og:image"]'),
      },
      jsonld: [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent),
      links: [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')),
      images: [...document.querySelectorAll('img')].map(i => ({
        src: i.getAttribute('src'), hasAlt: i.hasAttribute('alt'), alt: i.getAttribute('alt'),
      })),
      h1: [...document.querySelectorAll('h1')].map(h => h.textContent.trim()).filter(Boolean),
      words: text ? text.split(/\s+/).length : 0,
    };
  });
  return { status: resp?.status() ?? 0, ...facts };
}

/**
 * base: the URL being checked (prod or local preview). siteOrigin: the prod origin, so absolute
 * prod links found in sitemaps/llms.txt are checked against `base` instead (proof runs on localhost).
 * sample: a fixed list of paths to check instead of discovering pages. Proof passes the Baseline's
 * sample so before and after judge the same pages; a Fix that adds pages (a sitemap, server-rendered
 * links) must not be blamed for problems on pages the Baseline never looked at.
 */
export async function createContext(base, { siteOrigin, maxPages = 15, sample } = {}) {
  const origin = new URL(base).origin;
  const origins = new Set([origin, siteOrigin && new URL(siteOrigin).origin].filter(Boolean));
  const browser = await chromium.launch();
  const ctxOn = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 } });
  const ctxOff = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, javaScriptEnabled: false });
  const cache = new Map();

  // Map any URL on the site's own origin(s) onto the base origin; null for external URLs.
  const local = (u) => {
    try {
      const x = new URL(u, origin);
      if (!origins.has(x.origin)) return null;
      return origin + x.pathname + x.search;
    } catch { return null; }
  };

  async function get(path) {
    const url = local(path) ?? path;
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT) });
      return { status: r.status, type: r.headers.get('content-type') ?? '', text: await r.text(), url: r.url };
    } catch (e) {
      return { status: 0, type: '', text: String(e), url };
    }
  }

  async function snapshot(url, js) {
    const k = `${js ? 'on' : 'off'} ${url}`;
    if (!cache.has(k)) cache.set(k, (async () => {
      const page = await (js ? ctxOn : ctxOff).newPage();
      try {
        return await withTimeout(look(page, url, js), SNAPSHOT_BUDGET, `no snapshot within ${SNAPSHOT_BUDGET / 1000}s`);
      } catch (e) {
        return { status: 0, error: String(e.message ?? e), jsonld: [], links: [], images: [], h1: [], words: 0, og: {} };
      } finally {
        await page.close().catch(() => {});
      }
    })());
    return cache.get(k);
  }

  // Homepage + sitemap URLs + homepage links, same origin, capped. Sitemap first so route types are covered.
  let discovered;
  function discover() {
    return discovered ??= (async () => {
      const seen = new Set([origin + '/']);
      const sm = await sitemapUrls(get);
      const home = await snapshot(origin + '/', false);
      for (const u of [...sm.urls, ...home.links]) {
        const l = local(u);
        if (l && !/\.(xml|txt|pdf|png|jpe?g|webp|avif|svg)$/i.test(l)) seen.add(l.split('#')[0]);
      }
      return spread([...seen], maxPages);
    })();
  }
  const pinned = sample && [...new Set(sample)].map(p => local(p) ?? origin + p);
  const pages = () => (pinned ? Promise.resolve(pinned) : discover());

  return { base, origin, local, get, snapshot, pages, discover, sampled: !!pinned, close: () => browser.close() };
}

// Keep the homepage, then round-robin across first path segments so every route type is sampled.
export function spread(urls, n) {
  const [home, ...rest] = urls;
  const groups = new Map();
  for (const u of rest) {
    const seg = new URL(u).pathname.split('/')[1] ?? '';
    if (!groups.has(seg)) groups.set(seg, []);
    groups.get(seg).push(u);
  }
  const out = [home];
  const lists = [...groups.values()];
  for (let i = 0; out.length < n && lists.some(l => l.length); i++) {
    const l = lists[i % lists.length];
    if (l.length) out.push(l.shift());
  }
  return out;
}

// Parse /sitemap.xml (following one level of sitemap index). Returns {status, kind, urls, error}.
export async function sitemapUrls(get) {
  const r = await get('/sitemap.xml');
  if (r.status !== 200) return { status: r.status, kind: null, urls: [] };
  const locs = (t) => [...t.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => m[1].replace(/&amp;/g, '&'));
  if (/<sitemapindex/i.test(r.text)) {
    const urls = [];
    for (const child of locs(r.text).slice(0, 10)) {
      const c = await get(child);
      if (c.status === 200) urls.push(...locs(c.text));
    }
    return { status: 200, kind: 'index', urls };
  }
  if (/<urlset/i.test(r.text)) return { status: 200, kind: 'urlset', urls: locs(r.text) };
  return { status: 200, kind: 'unknown', urls: [], error: 'root element is neither <urlset> nor <sitemapindex>' };
}
