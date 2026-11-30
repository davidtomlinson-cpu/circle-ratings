// Catalogue search and add, for signed-in users.
//   POST { action: 'search', q, category? } -> { results, busy }
//   POST { action: 'add', key }             -> { title }
//   POST { action: 'describe', key }        -> { summary, url, image }  (opening of the Wikipedia article and its lead image, cached 30 days)
// Films, TV and books come from Wikidata, albums from MusicBrainz (both CC0, so we can store them).
// Titles are only ever written here, with the service role, after re-reading them at the source:
// the app can't invent or alter catalogue entries.
import {
  type Category, cirrusQuery, type Found, fromMusicBrainz, mbQuery, type MbReleaseGroup, normaliseQuery, parseKey,
  rankAlbums, rankByPopularity, type Source,
} from '../_shared/catalogue.ts';
import { admin } from '../_shared/admin.ts';
import { describeTitle } from '../_shared/descriptions.ts';
import { Busy, flushHealth, mb, wd, wdRows } from '../_shared/sources.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const CACHE_DAYS = 7;
const MAX = 15;
const CATS: Category[] = ['Movies', 'TV shows', 'Books', 'Albums'];

/** Full-text search limited to films, TV and books (or one of them). Falls back to Wikidata's spelling suggestion. */
async function fullText(q: string, category: Category | null): Promise<string[]> {
  const srsearch = cirrusQuery(q, category);
  if (!srsearch) return [];
  type Answer = { query?: { search?: { title: string }[]; searchinfo?: { suggestion?: string } } };
  const ask = async (text: string) =>
    (await wd({ action: 'query', list: 'search', srsearch: text, srlimit: '20', srprop: '', srinfo: 'suggestion', srnamespace: '0' })) as Answer;
  let r = await ask(srsearch);
  let ids = (r.query?.search ?? []).map((x) => x.title).filter((t) => /^Q\d+$/.test(t));
  const suggestion = r.query?.searchinfo?.suggestion;
  if (!ids.length && suggestion) {
    // "yelowstone" -> "yellowstone": keep the kind-of-item filter whatever the suggestion looks like.
    r = await ask(suggestion.includes('haswbstatement') ? suggestion : `${suggestion} ${srsearch.slice(srsearch.indexOf('haswbstatement'))}`);
    ids = (r.query?.search ?? []).map((x) => x.title).filter((t) => /^Q\d+$/.test(t));
  }
  return ids;
}

/** Name search: matches the start of a title or alias, across everything (filtered to films, TV and books below). */
async function prefixSearch(q: string): Promise<string[]> {
  const r = (await wd({ action: 'wbsearchentities', search: q, language: 'en', uselang: 'en', type: 'item', limit: '30' })) as {
    search?: { id: string }[];
  };
  return (r.search ?? []).map((x) => x.id);
}

/**
 * Films, TV and books: full-text search (right kind of item, words anywhere in the title) and name search
 * (half-typed words) side by side; full-text matches first. Either can fail on its own.
 */
async function searchWikidata(q: string, category: Category | null): Promise<Found[]> {
  const [full, prefix] = await Promise.allSettled([fullText(q, category), prefixSearch(q)]);
  if (full.status === 'rejected' && prefix.status === 'rejected') throw full.reason;
  const ids = [...new Set([...(full.status === 'fulfilled' ? full.value : []), ...(prefix.status === 'fulfilled' ? prefix.value : [])])].slice(0, 50);
  const rows = (await wdRows(ids)).filter((r) => !category || r.category === category);
  return rankByPopularity(rows).slice(0, MAX);
}

async function searchMusicBrainz(q: string): Promise<Found[]> {
  const r = (await mb(`release-group/?query=${encodeURIComponent(mbQuery(q))}&limit=40`)) as { 'release-groups'?: MbReleaseGroup[] };
  return rankAlbums(r['release-groups'] ?? [], q).slice(0, MAX);
}

// ---- Cache + mapping onto titles we already have -----------------------------

type Db = ReturnType<typeof admin>;

async function cached(db: Db, source: Source, q: string, run: () => Promise<Found[]>, scope = ''): Promise<Found[]> {
  // Each category is searched separately for films, TV and books, so it has its own cache entry ("drive#TV shows").
  const nq = normaliseQuery(q) + (scope ? `#${scope}` : '');
  const since = new Date(Date.now() - CACHE_DAYS * 86400000).toISOString();
  const hit = await db.from('catalogue_cache').select('results').eq('source', source).eq('query', nq).gte('fetched_at', since).maybeSingle();
  if (hit.data) return hit.data.results as Found[];
  const rows = await run();
  // Only cache real answers: an empty one may just mean the source was having a bad moment.
  if (rows.length) await db.from('catalogue_cache').upsert({ source, query: nq, results: rows, fetched_at: new Date().toISOString() });
  return rows;
}

type Row = { key: string; category: Category; title: string; creator: string; year: string; source: string };
const pub = (f: Found | Row): Row => ({ key: f.key, category: f.category, title: f.title, creator: f.creator, year: f.year, source: f.source });

/** Swap any result we already hold (e.g. The Godfather is 'Movies#0') for our own row, so ratings stay together. */
async function useExisting(db: Db, rows: Found[]): Promise<Row[]> {
  const wds = rows.map((r) => r.wikidata_id).filter(Boolean) as string[];
  const mbs = rows.map((r) => r.musicbrainz_id).filter(Boolean) as string[];
  const [a, b] = await Promise.all([
    wds.length ? db.from('titles').select('key, category, title, creator, year, source, wikidata_id').in('wikidata_id', wds) : { data: [] },
    mbs.length ? db.from('titles').select('key, category, title, creator, year, source, musicbrainz_id').in('musicbrainz_id', mbs) : { data: [] },
  ]);
  const byWd = new Map((a.data ?? []).map((t: Row & { wikidata_id: string }) => [t.wikidata_id, t]));
  const byMb = new Map((b.data ?? []).map((t: Row & { musicbrainz_id: string }) => [t.musicbrainz_id, t]));
  return rows.map((r) => pub((r.wikidata_id && byWd.get(r.wikidata_id)) || (r.musicbrainz_id && byMb.get(r.musicbrainz_id)) || r));
}

// ---- Actions -----------------------------------------------------------------

async function search(db: Db, q: string, category: Category | null) {
  const want = (s: Source) => (s === 'musicbrainz' ? !category || category === 'Albums' : category !== 'Albums');
  const busy: Source[] = [];
  const run = async (s: Source, fn: (q: string) => Promise<Found[]>) => {
    if (!want(s)) return [];
    try {
      return await cached(db, s, q, () => fn(q), s === 'wikidata' && category ? category : '');
    } catch (e) {
      console.error('catalogue search', s, String(e));
      busy.push(s);
      return [];
    }
  };
  const [w, m] = await Promise.all([run('wikidata', (x) => searchWikidata(x, category)), run('musicbrainz', searchMusicBrainz)]);
  let rows = [...w.filter((r) => !category || r.category === category), ...m];
  if (!category) {
    // Mixing films, books and albums: exact title matches first, then the most popular.
    // (Wikipedia-article counts and album release counts are rough but comparable.)
    const nq = normaliseQuery(q);
    const exact = (r: Found) => (normaliseQuery(r.title) === nq ? 1 : 0);
    rows = rows.map((r, i) => ({ r, i })).sort((a, b) => exact(b.r) - exact(a.r) || b.r.popularity - a.r.popularity || a.i - b.i).map((x) => x.r);
  }
  return { results: await useExisting(db, rows), busy };
}

async function add(db: Db, key: string) {
  // Books from the sales charts with no Wikidata entry ('ap:<Apple id>') are made by the trending job only.
  if (/^ap:[0-9]{1,20}$/.test(key)) {
    const { data } = await db.from('titles').select('id, key, category, title, creator, year, source').eq('key', key).maybeSingle();
    return data ? { status: 200, body: { title: data } } : { status: 404, body: { error: 'not_found' } };
  }
  const parsed = parseKey(key);
  if (!parsed) return { status: 400, body: { error: 'bad_key' } };
  const col = parsed.source === 'wikidata' ? 'wikidata_id' : 'musicbrainz_id';
  const existing = async () =>
    (await db.from('titles').select('id, key, category, title, creator, year, source').or(`key.eq."${key}",${col}.eq.${parsed.id}`).limit(1).maybeSingle()).data;
  const have = await existing();
  if (have) return { status: 200, body: { title: have } };

  // Re-read it at the source: never trust title details sent by the app.
  let found: Found | null = null;
  try {
    if (parsed.source === 'wikidata') {
      found = (await wdRows([parsed.id]))[0] ?? null;
    } else {
      found = fromMusicBrainz((await mb(`release-group/${parsed.id}?inc=artist-credits`)) as MbReleaseGroup);
    }
  } catch (e) {
    return { status: e instanceof Busy ? 503 : 502, body: { error: e instanceof Busy ? 'catalogue_busy' : 'catalogue_error' } };
  }
  if (!found) return { status: 404, body: { error: 'not_a_title' } };

  const { error } = await db.from('titles').insert({
    key: found.key, category: found.category, title: found.title, creator: found.creator, year: found.year,
    source: found.source, wikidata_id: found.wikidata_id, musicbrainz_id: found.musicbrainz_id, popularity: found.popularity,
  });
  if (error && error.code !== '23505') { console.error('catalogue add', error.message); return { status: 500, body: { error: 'save_failed' } }; }
  return { status: 200, body: { title: await existing() } };
}

/** A short description for a title (see _shared/descriptions.ts). */
async function describe(db: Db, key: string) {
  const { data: t } = await db.from('titles').select('id, wikidata_id, musicbrainz_id, title, creator, category').eq('key', key).maybeSingle();
  if (!t) return { status: 404, body: { error: 'not_found' } };
  return await describeTitle(db, t);
}

async function handle(req: Request, db: Db): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
  const { data: who, error: authError } = await db.auth.getUser(token);
  if (authError || !who.user) return json(401, { error: 'unauthorized' });

  let body: { action?: string; q?: string; category?: string; key?: string };
  try { body = await req.json(); } catch { return json(400, { error: 'bad_json' }); }

  if (body.action === 'search') {
    const q = (body.q ?? '').trim().slice(0, 100);
    if (q.length < 2) return json(200, { results: [], busy: [] });
    const category = CATS.includes(body.category as Category) ? (body.category as Category) : null;
    return json(200, await search(db, q, category));
  }
  if (body.action === 'add' && typeof body.key === 'string') {
    const r = await add(db, body.key);
    return json(r.status, r.body);
  }
  if (body.action === 'describe' && typeof body.key === 'string' && body.key.length <= 100) {
    const r = await describe(db, body.key);
    return json(r.status, r.body);
  }
  return json(400, { error: 'bad_action' });
}

Deno.serve(async (req) => {
  const db = admin();
  try {
    return await handle(req, db);
  } finally {
    await flushHealth(db); // how Wikidata, MusicBrainz and Wikipedia answered during this request
  }
});
