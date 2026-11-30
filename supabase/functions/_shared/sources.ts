// Network helpers for the outside catalogue sources, shared by the catalogue and trending-refresh functions.
import { type Found, fromWikidata, isOneBook, labelOf, type WdEntity, wdCreatorIds } from './catalogue.ts';
import { resolveTitles, sameBook, sumDays } from './trending.ts';

// Both sources ask for an identifying User-Agent with a way to contact us. Set CATALOGUE_CONTACT
// (a support email or web page) as a function secret before launch.
export const UA = `SofaClub/1.0 (${Deno.env.get('CATALOGUE_CONTACT') || 'catalogue lookups'})`;
// Optional Wikimedia OAuth 2.0 access token: signed requests get much higher rate limits.
// Tolerates a pasted "Bearer " prefix or stray spaces. If Wikimedia rejects it (401/403), we carry on without it
// for the rest of this request and log it as 'wikimedia-token' failed in source_health, so search never breaks.
const WM_TOKEN = (Deno.env.get('WIKIMEDIA_TOKEN') ?? '').trim().replace(/^Bearer\s+/i, '');
let tokenRejected = false;
const wmAuth = (): Record<string, string> => (WM_TOKEN && !tokenRejected ? { Authorization: `Bearer ${WM_TOKEN}` } : {});

export class Busy extends Error {}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- Health tally: how each source answered during this request (flushed to source_health) ----------

type Outcome = 'ok' | 'busy' | 'failed';
const SOURCE_BY_HOST: Record<string, string> = {
  'www.wikidata.org': 'wikidata', 'query.wikidata.org': 'wikidata-query', 'en.wikipedia.org': 'wikipedia',
  'wikimedia.org': 'wikimedia-pageviews', 'musicbrainz.org': 'musicbrainz', 'api.listenbrainz.org': 'listenbrainz',
  'openlibrary.org': 'openlibrary', 'rss.applemarketingtools.com': 'apple-books', 'www.googleapis.com': 'google-books',
};
let tally: Record<string, Record<Outcome, number>> = {};
export function mark(source: string, outcome: Outcome, n = 1) {
  const t = (tally[source] ??= { ok: 0, busy: 0, failed: 0 });
  t[outcome] = Math.max(0, t[outcome] + n);
}
const markUrl = (url: string, outcome: Outcome) => mark(SOURCE_BY_HOST[new URL(url).host] ?? new URL(url).host, outcome);

/** Save this request's tally (call once, at the end of a request). Never throws. */
export async function flushHealth(db: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown> }) {
  const counts = tally;
  tally = {};
  if (!Object.keys(counts).length) return;
  try { await db.rpc('record_source_health', { p_counts: counts }); } catch { /* logging must never break a request */ }
}

export async function fetchJson(url: string, init: { headers?: Record<string, string>; body?: string; method?: string } = {}, tries = 3, wait = 1200): Promise<unknown> {
  for (let i = 0; i < tries; i++) {
    let r: Response;
    try {
      r = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...init.headers } });
    } catch (e) {
      markUrl(url, 'failed');
      throw e;
    }
    if (r.ok) { markUrl(url, 'ok'); return r.json(); }
    // 429 (Wikimedia) and 503 (MusicBrainz) mean "slow down": wait a little and try again.
    if (r.status === 429 || r.status === 503) {
      markUrl(url, 'busy');
      await r.body?.cancel();
      if (i < tries - 1) { await sleep(wait * (i + 1)); continue; }
      throw new Busy(`${new URL(url).host} is busy`);
    }
    // A 404 is a normal answer (no such page), not the source failing.
    markUrl(url, r.status === 404 ? 'ok' : 'failed');
    await r.body?.cancel();
    throw new Error(`${new URL(url).host} answered ${r.status}`);
  }
  throw new Busy('busy');
}

// ---- Wikidata ---------------------------------------------------------------

export async function wd(params: Record<string, string>, tries = 3, wait = 1200) {
  const url = 'https://www.wikidata.org/w/api.php?' + new URLSearchParams({ ...params, format: 'json', formatversion: '2' });
  let r: { error?: { code?: string } };
  try {
    r = (await fetchJson(url, { headers: wmAuth() }, tries, wait)) as { error?: { code?: string } };
  } catch (e) {
    // A rejected token: fall back to asking anonymously, and remember for the rest of this request.
    if (!WM_TOKEN || tokenRejected || !/answered 40[13]/.test(String(e))) throw e;
    tokenRejected = true;
    mark('wikidata', 'failed', -1); // the source is fine; it was our token
    mark('wikimedia-token', 'failed');
    console.error('WIKIMEDIA_TOKEN was rejected by Wikidata; continuing without it');
    r = (await fetchJson(url, {}, tries, wait)) as { error?: { code?: string } };
  }
  // Wikidata sometimes refuses inside a normal 200 answer (rate limited, server lag). Treat that as busy,
  // never as "no results", or we'd cache an empty answer.
  if (r.error) {
    mark('wikidata', 'ok', -1); // fetchJson counted it as ok; it was really a refusal
    mark('wikidata', 'busy');
    throw new Busy(`wikidata: ${r.error.code ?? 'error'}`);
  }
  return r;
}

export async function wdEntities(ids: string[], props: string, tries = 3, wait = 1200): Promise<Record<string, WdEntity>> {
  if (!ids.length) return {};
  const r = (await wd({ action: 'wbgetentities', ids: ids.slice(0, 50).join('|'), props, languages: 'en|en-gb|mul' }, tries, wait)) as {
    entities?: Record<string, WdEntity>;
  };
  return r.entities ?? {};
}

/** Full title rows for up to 50 Wikidata items, in the order given. Unknown or non-title items are dropped. */
export async function wdRows(ids: string[], tries = 3, wait = 1200): Promise<Found[]> {
  const ents = await wdEntities(ids, 'labels|claims|sitelinks', tries, wait);
  const people = [...new Set(Object.values(ents).flatMap(wdCreatorIds))];
  const pe = await wdEntities(people, 'labels', tries, wait);
  const names = Object.fromEntries(Object.entries(pe).map(([k, e]) => [k, labelOf(e)]));
  return ids.map((id) => ents[id] && fromWikidata(ents[id], names)).filter((x): x is Found => !!x);
}

/** Of these Wikidata items, the ones that aren't a single book (series, franchises, short stories). */
export async function notOneBook(ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 50) {
    const ents = await wdEntities(ids.slice(i, i + 50), 'claims', 4, 2000);
    for (const [id, e] of Object.entries(ents)) if (!isOneBook(e)) out.add(id);
    if (i + 50 < ids.length) await sleep(800);
  }
  return out;
}

// Google Books API key (a function secret, never in code). Without it, Google Books is skipped.
const GOOGLE_BOOKS_KEY = (Deno.env.get('GOOGLE_BOOKS_API_KEY') ?? '').trim();

/**
 * A book's cover from Google Books, which has new releases from the day they come out. Same matching rule as
 * Open Library (same title, an author in common). Returns the cover address, or null. Never throws.
 */
export async function googleBooksCover(title: string, author: string): Promise<string | null> {
  if (!GOOGLE_BOOKS_KEY || !title.trim()) return null;
  try {
    const first = author.split(/\s*(?:&|,| and | with )\s*/i)[0] ?? '';
    const q = `intitle:"${title.replace(/"/g, '')}"` + (first ? ` inauthor:"${first.replace(/"/g, '')}"` : '');
    const url = 'https://www.googleapis.com/books/v1/volumes?' + new URLSearchParams({
      q, maxResults: '5', printType: 'books', fields: 'items(id,volumeInfo(title,authors,imageLinks/thumbnail))', key: GOOGLE_BOOKS_KEY,
    });
    const r = (await fetchJson(url, {}, 2, 1500)) as { items?: { id?: string; volumeInfo?: { title?: string; authors?: string[]; imageLinks?: { thumbnail?: string } } }[] };
    const hit = (r.items ?? []).find((v) =>
      v.id && /^[A-Za-z0-9_-]{6,20}$/.test(v.id) && v.volumeInfo?.imageLinks?.thumbnail && v.volumeInfo.title &&
      sameBook({ title, author }, { title: v.volumeInfo.title, creator: (v.volumeInfo.authors ?? []).join(', ') }));
    // Built from the volume id rather than copied: a fixed, https address at a usable size.
    return hit ? `https://books.google.com/books/content?id=${hit.id}&printsec=frontcover&img=1&zoom=1&fife=w400` : null;
  } catch {
    return null;
  }
}

/**
 * A book's cover from Open Library, found by title and author (only a result with the same title and an author
 * in common counts). For books with no Wikipedia picture, such as most bestselling commercial fiction.
 * Returns the cover image address, or null. Never throws: a missing cover is not worth failing over.
 */
export async function openLibraryCover(title: string, author: string): Promise<string | null> {
  if (!title.trim()) return null;
  try {
    const first = author.split(/\s*(?:&|,| and | with )\s*/i)[0] ?? '';
    const url = 'https://openlibrary.org/search.json?' + new URLSearchParams({
      title, ...(first ? { author: first } : {}), limit: '5', fields: 'title,author_name,cover_i',
    });
    const r = (await fetchJson(url, {}, 2, 1500)) as { docs?: { title?: string; author_name?: string[]; cover_i?: number }[] };
    const doc = (r.docs ?? []).find((d) => d.cover_i && d.title && sameBook({ title, author }, { title: d.title, creator: (d.author_name ?? []).join(', ') }));
    return doc ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : null;
  } catch {
    return null;
  }
}

/** Wikidata Query Service (SPARQL). One query can look up hundreds of items at once. */
export async function sparql(query: string): Promise<{ results: { bindings: Record<string, { value: string }>[] } }> {
  return (await fetchJson('https://query.wikidata.org/sparql', {
    method: 'POST',
    headers: { Accept: 'application/sparql-results+json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ query }).toString(),
  }, 3, 3000)) as { results: { bindings: Record<string, { value: string }>[] } };
}

// ---- MusicBrainz ------------------------------------------------------------

export const mb = (path: string) => fetchJson(`https://musicbrainz.org/ws/2/${path}${path.includes('?') ? '&' : '?'}fmt=json`);

// ---- English Wikipedia: a week of views for many articles at once ----------

/**
 * Total views over the last 7 days for each article, 50 articles per request (Wikipedia's own API).
 * Keys are the titles as given; an article that doesn't exist is left out.
 */
export async function wikiViews(titles: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const [t, days] of await wikiHistory(titles, 7)) out.set(t, sumDays(days));
  return out;
}

/**
 * Daily views (date -> views) over the last `days` days (up to 60) for each article, 50 per request.
 * Keys are the titles as given; an article that doesn't exist is left out.
 */
export async function wikiHistory(titles: string[], days = 60): Promise<Map<string, Record<string, number | null>>> {
  const out = new Map<string, Record<string, number | null>>();
  type Page = { title: string; missing?: boolean; pageviews?: Record<string, number | null> };
  type Answer = { continue?: Record<string, string>; query?: { pages?: Page[]; normalized?: { from: string; to: string }[]; redirects?: { from: string; to: string }[] } };
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const views = new Map<string, Record<string, number | null>>();
    let moves: Answer['query'] = {};
    // Wikipedia may split a long answer: keep asking ("continue") until every page has its figures.
    let cont: Record<string, string> | undefined = {};
    for (let round = 0; cont && round < 6; round++) {
      const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
        action: 'query', prop: 'pageviews', pvipdays: String(days), redirects: '1', titles: batch.join('|'), format: 'json', formatversion: '2', ...cont,
      });
      const r = (await fetchJson(url, {}, 3, 2000)) as Answer;
      if (round === 0) moves = r.query;
      for (const p of r.query?.pages ?? []) if (!p.missing && p.pageviews) views.set(p.title, { ...views.get(p.title), ...p.pageviews });
      cont = r.continue;
      if (cont) await sleep(300);
    }
    for (const [asked, page] of resolveTitles(batch, moves?.normalized, moves?.redirects)) {
      if (views.has(page)) out.set(asked, views.get(page)!);
    }
    await sleep(500);
  }
  return out;
}

/** English Wikipedia article titles for Wikidata items (50 per request). Items without one are left out. */
export async function enwikiArticles(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 50) {
    const r = (await wd({ action: 'wbgetentities', ids: ids.slice(i, i + 50).join('|'), props: 'sitelinks', sitefilter: 'enwiki' }, 4, 2000)) as {
      entities?: Record<string, { sitelinks?: { enwiki?: { title: string } } }>;
    };
    for (const [id, e] of Object.entries(r.entities ?? {})) if (e.sitelinks?.enwiki?.title) out.set(id, e.sitelinks.enwiki.title);
    await sleep(800);
  }
  return out;
}

/** Article titles in an English Wikipedia category (articles only, not sub-categories). */
export async function categoryArticles(category: string, max = 1500): Promise<string[]> {
  const out: string[] = [];
  let cont: Record<string, string> | undefined = {};
  for (let round = 0; cont && out.length < max && round < 10; round++) {
    const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
      action: 'query', list: 'categorymembers', cmtitle: `Category:${category}`, cmnamespace: '0', cmlimit: '500', format: 'json', formatversion: '2', ...cont,
    });
    const r = (await fetchJson(url, {}, 3, 2000)) as { continue?: Record<string, string>; query?: { categorymembers?: { title: string }[] } };
    out.push(...(r.query?.categorymembers ?? []).map((m) => m.title));
    cont = r.continue;
    await sleep(300);
  }
  return out.slice(0, max);
}

/** Wikidata item for each English Wikipedia article (50 per request). Articles without one are left out. */
export async function wikidataForArticles(titles: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
      action: 'query', prop: 'pageprops', ppprop: 'wikibase_item', redirects: '1', titles: batch.join('|'), format: 'json', formatversion: '2',
    });
    const r = (await fetchJson(url, {}, 3, 2000)) as {
      query?: { pages?: { title: string; pageprops?: { wikibase_item?: string } }[]; normalized?: { from: string; to: string }[]; redirects?: { from: string; to: string }[] };
    };
    const item = new Map((r.query?.pages ?? []).filter((p) => p.pageprops?.wikibase_item).map((p) => [p.title, p.pageprops!.wikibase_item!]));
    for (const [asked, page] of resolveTitles(batch, r.query?.normalized, r.query?.redirects)) {
      if (item.has(page)) out.set(page, item.get(page)!);
    }
    await sleep(300);
  }
  return out;
}
