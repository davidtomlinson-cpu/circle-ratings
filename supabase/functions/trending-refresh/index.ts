// Builds "Trending this week" from outside the app, once a day (pg_cron → pg_net → here).
//   Films, TV and books: the most-read English Wikipedia articles over the last 7 days, kept only if
//   Wikidata says they're a film, series or book. Films out in UK cinemas in the last 8 weeks (and not
//   distributed by a streaming service) are also marked "in cinemas".
//   Albums: ListenBrainz's most-played albums this week, re-ranked by an estimate of how many different people
//   played them (so a few superfans can't fill the chart), kept only if MusicBrainz says they're studio albums.
// Titles are saved in `titles` (like a catalogue add), then each category's list is replaced in one go.
// If a source is busy or fails, that category keeps yesterday's list.
// Books are ranked from their own candidate list (task 'book-candidates', 04:47 UTC) by a week of views.
// Tasks (POST body {task}): 'all' builds the lists (05:17 UTC); 'describe' fetches descriptions for trending
// titles that lack a fresh one, so they open instantly (05:47); 'retry' redoes 'all' only if the lists weren't
// updated in the last 20 hours (08:47 and 11:47).
import { type Category, type Found, fromMusicBrainz, type MbReleaseGroup, WD_TYPES } from '../_shared/catalogue.ts';
import { admin } from '../_shared/admin.ts';
import { type DescTitle, fetchDescriptions, isFresh } from '../_shared/descriptions.ts';
import { categoryArticles, enwikiArticles, notOneBook, wikiHistory, fetchJson, flushHealth, mb, sleep, sparql, UA, wdRows, wikidataForArticles, wikiViews } from '../_shared/sources.ts';
import {
  type FilmDate, inCinemas, ukRelease,
  estimateListeners, lastDays, type ListenRow, mergeListens, type Popularity, sumWikiViews, topPerCategory, viewLift, type WikiTopDay,
} from '../_shared/trending.ts';

const KEEP = 50; // per category
const RECENT_BOOKS = 150; // most-read recent books kept as candidates each day
const CANDIDATES = 500; // most-read articles to check each day

type Db = ReturnType<typeof admin>;
type Ranked = Found & { score: number };

// ---- Films, TV and books from Wikipedia page views ----------------------------

async function fromWikipedia(): Promise<Ranked[]> {
  const days: WikiTopDay[] = [];
  // The newest day is sometimes not published yet: look back 9 days and use the 7 newest that exist.
  for (const d of lastDays(9)) {
    try {
      days.push((await fetchJson(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/${d}`)) as WikiTopDay);
    } catch {
      // not published yet, or a hiccup: skip the day
    }
    if (days.length === 7) break;
  }
  if (days.length < 5) throw new Error(`only ${days.length} days of Wikipedia page views`);
  const top = sumWikiViews(days).slice(0, CANDIDATES);

  // One query finds which of these articles are films, series or books.
  const types = Object.values(WD_TYPES).flatMap((s) => [...s]).map((q) => `wd:${q}`).join(' ');
  const names = top.map((t) => `${JSON.stringify(t.title)}@en`).join(' ');
  const res = await sparql(
    `SELECT ?name ?item WHERE { VALUES ?name { ${names} } ?a schema:name ?name; schema:isPartOf <https://en.wikipedia.org/>; schema:about ?item. ?item wdt:P31 ?t. VALUES ?t { ${types} } }`,
  );
  const item = new Map(res.results.bindings.map((b) => [b.name.value, b.item.value.split('/').pop()!]));
  const ranked = top.filter((t) => item.has(t.title)).map((t) => ({ id: item.get(t.title)!, views: t.views }));
  const views = new Map<string, number>();
  for (const r of ranked) views.set(r.id, (views.get(r.id) ?? 0) + r.views);
  const ids = [...views.keys()];

  // Full details (title, creator, year) for the matches, 50 at a time, gently.
  const rows: Found[] = [];
  for (let i = 0; i < ids.length && i < 200; i += 50) {
    rows.push(...(await wdRows(ids.slice(i, i + 50), 6, 3000)));
    await sleep(1500);
  }
  return rows.map((f) => ({ ...f, score: views.get(f.wikidata_id!) ?? 0 })).sort((a, b) => b.score - a.score);
}

// ---- Books: their own candidates, ranked by a week of Wikipedia views ---------------

// Wikipedia's overall most-read list has only a handful of books, so books are ranked from their own list:
// this year's and the last two years' novels and non-fiction (refreshed daily at 04:47), every book in SofaClub (classics, Top 50,
// books people added), and any book already on the most-read list.
/**
 * The 04:47 run: refresh the saved candidate list from Wikipedia's year categories ("2026 novels",
 * "2025 non-fiction books" ...): light, reliable lookups. If Wikipedia is busy, the saved list stays.
 */
async function refreshBookCandidates(db: Db, report: Record<string, string | number>) {
  const year = new Date().getUTCFullYear();
  const cats = [year, year - 1, year - 2].flatMap((y) => [`${y} novels`, `${y} non-fiction books`]);
  try {
    const titles = new Set<string>();
    for (const c of cats) for (const t of await categoryArticles(c)) titles.add(t);
    // Keep the 150 most-read of them as candidates, so the 05:17 ranking stays quick.
    const views = await wikiViews([...titles]);
    const leaders = [...views].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, RECENT_BOOKS).map(([t]) => t);
    const items = await wikidataForArticles(leaders);
    const now = new Date().toISOString();
    const rows = [...new Map([...items].map(([article, wikidata_id]) => [wikidata_id, article])).entries()]
      .map(([wikidata_id, article]) => ({ wikidata_id, article, source: 'recent', updated_at: now }));
    if (rows.length < 20) throw new Error(`only ${rows.length} recent books found`);
    const { error } = await db.from('book_candidates').upsert(rows, { onConflict: 'wikidata_id' });
    if (error) throw new Error(error.message);
    // Recent books that are no longer among the leaders go.
    await db.from('book_candidates').delete().eq('source', 'recent').lt('updated_at', now);
    report.recentChecked = titles.size;
    report.recentBooks = rows.length;
  } catch (e) {
    report.recentBooks = `kept the saved list (${String(e)})`;
  }
  try {
    // Every book in SofaClub that isn't a candidate yet.
    const { data: books } = await db.from('titles').select('wikidata_id').eq('category', 'Books').not('wikidata_id', 'is', null).limit(2000);
    const { data: have } = await db.from('book_candidates').select('wikidata_id');
    const known = new Set((have ?? []).map((r) => r.wikidata_id));
    const missing = [...new Set((books ?? []).map((b) => b.wikidata_id as string))].filter((id) => !known.has(id));
    const articles = await enwikiArticles(missing.slice(0, 500));
    const rows = [...articles].map(([wikidata_id, article]) => ({ wikidata_id, article, source: 'catalogue', updated_at: new Date().toISOString() }));
    if (rows.length) await db.from('book_candidates').upsert(rows, { onConflict: 'wikidata_id' });
    report.catalogueBooks = rows.length;
  } catch (e) {
    report.catalogueBooks = `skipped (${String(e)})`;
  }
}

const SPIKE = 2; // an older book joins the list only while this week's readers are at least twice its usual
const SPIKE_MIN_VIEWS = 1000; // ...and enough people to matter

/**
 * Rank book candidates by a week of views. Single books only. Books from the last three years always count;
 * older ones (classics, Top 50, books people added) only while they're spiking, so the list shows what is
 * being read about now rather than the classics students look up every week.
 */
async function booksByViews(db: Db, fromTop: Ranked[], report: Record<string, string | number>): Promise<Ranked[]> {
  const { data } = await db.from('book_candidates').select('wikidata_id, article, source');
  const article = new Map((data ?? []).map((r) => [r.wikidata_id as string, r.article as string]));
  const thisYear = new Date().getUTCFullYear();
  const recent = new Set((data ?? []).filter((r) => r.source === 'recent').map((r) => r.wikidata_id as string));
  for (const r of fromTop) if (Number(r.year) >= thisYear - 2) recent.add(r.wikidata_id!);
  const topIds = fromTop.map((r) => r.wikidata_id!).filter((id) => !article.has(id));
  for (const [id, a] of await enwikiArticles(topIds)) article.set(id, a);
  if (article.size < 20) throw new Error(`only ${article.size} book candidates`);

  const byArticle = new Map<string, string>(); // article → wikidata id
  for (const [id, a] of article) byArticle.set(a, id);
  const views = await wikiViews([...byArticle.keys()]);
  // Older books with a busy week: compare it with their usual week.
  const older = [...views].filter(([a, v]) => !recent.has(byArticle.get(a)!) && v >= SPIKE_MIN_VIEWS).map(([a]) => a);
  const spiking = new Set<string>();
  for (const [a, days] of await wikiHistory(older, 60)) if (viewLift(days).lift >= SPIKE) spiking.add(byArticle.get(a)!);
  report.booksSpiking = spiking.size;
  const ranked = [...views]
    .map(([a, v]) => ({ id: byArticle.get(a)!, views: v }))
    .filter((r) => r.views > 0 && (recent.has(r.id) || spiking.has(r.id)))
    .sort((x, y) => y.views - x.views);

  // Full details for the leaders (books already on the most-read list are known), keeping only real books.
  const known = new Map(fromTop.map((r) => [r.wikidata_id!, r]));
  const lead = ranked.slice(0, KEEP + 30); // spare places for any that aren't single books
  const need = lead.map((r) => r.id).filter((id) => !known.has(id));
  const found = new Map<string, Found>();
  for (let i = 0; i < need.length; i += 50) {
    for (const f of await wdRows(need.slice(i, i + 50), 6, 3000)) found.set(f.wikidata_id!, f);
    await sleep(1500);
  }
  const books = lead
    .map((r) => {
      const f = known.get(r.id) ?? found.get(r.id);
      return f && f.category === 'Books' ? { ...f, score: r.views } : null;
    })
    .filter((r): r is Ranked => !!r);
  // Leave out series, franchises and short stories ("James Bond", an Asimov story in the news).
  const skip = await notOneBook(books.map((b) => b.wikidata_id!));
  if (skip.size) report.booksSkipped = books.filter((b) => skip.has(b.wikidata_id!)).map((b) => b.title).join(', ');
  return books.filter((b) => !skip.has(b.wikidata_id!)).slice(0, KEEP);
}

// ---- In cinemas -----------------------------------------------------------------

type Cinema = { inCinemas: boolean; release: string | null };

/** For trending films: UK release date, and whether they're in cinemas now (not streaming-only). */
async function cinemaInfo(ids: string[]): Promise<Map<string, Cinema>> {
  const out = new Map<string, Cinema>();
  if (!ids.length) return out;
  const values = ids.map((q) => `wd:${q}`).join(' ');
  const dates = await sparql(
    `SELECT ?item ?date ?place WHERE { VALUES ?item { ${values} } ?item p:P577 ?st. ?st ps:P577 ?date. OPTIONAL { ?st pq:P291 ?place } }`,
  );
  await sleep(1000);
  // Distributed by a video streaming service or video-on-demand service (Netflix, Apple TV, Disney+ ...).
  const streamed = await sparql(
    `SELECT DISTINCT ?item WHERE { VALUES ?item { ${values} } ?item wdt:P750 ?d. ?d wdt:P31 ?t. VALUES ?t { wd:Q59152282 wd:Q723685 } }`,
  );
  const qid = (v: string) => v.split('/').pop()!;
  const streaming = new Set(streamed.results.bindings.map((b) => qid(b.item.value)));
  const byFilm = new Map<string, FilmDate[]>();
  for (const b of dates.results.bindings) {
    const id = qid(b.item.value);
    if (!byFilm.has(id)) byFilm.set(id, []);
    byFilm.get(id)!.push({ date: b.date.value, place: b.place ? qid(b.place.value) : null });
  }
  for (const id of ids) {
    const release = ukRelease(byFilm.get(id) ?? []);
    out.set(id, { release, inCinemas: !streaming.has(id) && inCinemas(release) });
  }
  return out;
}

// ---- Albums from ListenBrainz -------------------------------------------------

async function fromListenBrainz(): Promise<Ranked[]> {
  const r = (await fetchJson('https://api.listenbrainz.org/1/stats/sitewide/release-groups?range=week&count=100')) as {
    payload?: { release_groups?: ListenRow[] };
  };
  const weekly = mergeListens(r.payload?.release_groups ?? []);
  if (!weekly.length) throw new Error('ListenBrainz returned no albums');
  const pop = (await fetchJson('https://api.listenbrainz.org/1/popularity/release-group', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ release_group_mbids: weekly.map((w) => w.mbid) }),
  })) as Popularity[];
  const merged = estimateListeners(weekly, pop).slice(0, 80).map((x) => ({ mbid: x.mbid, listens: x.listeners }));
  const out: Ranked[] = [];
  // Look the albums up in MusicBrainz in two searches (by id), to get the type and the artist credit.
  for (let i = 0; i < merged.length; i += 40) {
    const part = merged.slice(i, i + 40);
    const q = part.map((m) => `rgid:${m.mbid}`).join(' OR ');
    const res = (await mb(`release-group/?limit=100&query=${encodeURIComponent(q)}`)) as { 'release-groups'?: MbReleaseGroup[] };
    const byId = new Map((res['release-groups'] ?? []).map((g) => [g.id, g]));
    for (const m of part) {
      const g = byId.get(m.mbid);
      if (!g || (g['secondary-types'] ?? []).length) continue; // studio albums only: no live, compilations, soundtracks
      const f = fromMusicBrainz(g);
      if (f) out.push({ ...f, score: m.listens });
    }
    await sleep(1100); // MusicBrainz allows about one request a second
  }
  return out;
}

// ---- Saving -------------------------------------------------------------------

/** Make sure every title is in `titles` (reusing linked ones, e.g. a Top 50 entry), and return their ids. */
async function saveTitles(db: Db, rows: Ranked[]): Promise<Map<string, number>> {
  const wds = rows.map((r) => r.wikidata_id).filter(Boolean) as string[];
  const mbs = rows.map((r) => r.musicbrainz_id).filter(Boolean) as string[];
  const lookup = async () => {
    const [a, b] = await Promise.all([
      wds.length ? db.from('titles').select('id, wikidata_id').in('wikidata_id', wds) : { data: [] as { id: number; wikidata_id: string }[] },
      mbs.length ? db.from('titles').select('id, musicbrainz_id').in('musicbrainz_id', mbs) : { data: [] as { id: number; musicbrainz_id: string }[] },
    ]);
    const m = new Map<string, number>();
    for (const t of a.data ?? []) m.set(t.wikidata_id, t.id);
    for (const t of b.data ?? []) m.set(t.musicbrainz_id, t.id);
    return m;
  };
  let have = await lookup();
  const missing = rows.filter((r) => !have.has((r.wikidata_id ?? r.musicbrainz_id)!));
  if (missing.length) {
    const { error } = await db.from('titles').upsert(
      missing.map((f) => ({
        key: f.key, category: f.category, title: f.title, creator: f.creator, year: f.year, source: f.source,
        wikidata_id: f.wikidata_id, musicbrainz_id: f.musicbrainz_id, popularity: f.popularity,
      })),
      { onConflict: 'key', ignoreDuplicates: true },
    );
    if (error) throw new Error(`saving titles: ${error.message}`);
    have = await lookup();
  }
  return have;
}

async function replace(
  db: Db, category: Category, source: 'wikipedia' | 'listenbrainz', rows: Ranked[], ids: Map<string, number>, cinema = new Map<string, Cinema>(),
) {
  const list = rows
    .map((r) => {
      const c = r.wikidata_id ? cinema.get(r.wikidata_id) : undefined;
      return { title_id: ids.get((r.wikidata_id ?? r.musicbrainz_id)!), score: r.score, in_cinemas: c?.inCinemas ?? false, release_date: c?.release ?? null };
    })
    .filter((r) => r.title_id)
    .slice(0, KEEP);
  if (list.length < 5) throw new Error(`${category}: only ${list.length} titles`);
  const { data, error } = await db.rpc('replace_world_trending', { p_category: category, p_source: source, p_rows: list });
  if (error) throw new Error(`${category}: ${error.message}`);
  return data as number;
}

/** Build all the lists (the 05:17 run). */
async function refreshAll(db: Db, report: Record<string, string | number>) {
  const jobs: [string, () => Promise<void>][] = [
    ['wikipedia', async () => {
      let rows = topPerCategory(await fromWikipedia(), KEEP);
      // Books get their own, fuller ranking; if that fails, the few from the most-read list are used.
      try {
        const books = await booksByViews(db, rows.filter((r) => r.category === 'Books'), report);
        report.bookCandidatesRanked = books.length;
        if (books.length >= 5) rows = [...rows.filter((r) => r.category !== 'Books'), ...books];
      } catch (e) {
        report.bookCandidatesRanked = `used the most-read list only (${String(e)})`;
      }
      const ids = await saveTitles(db, rows);
      let cinema = new Map<string, Cinema>();
      try {
        cinema = await cinemaInfo(rows.filter((r) => r.category === 'Movies').map((r) => r.wikidata_id!));
        report.inCinemas = [...cinema.values()].filter((c) => c.inCinemas).length;
      } catch (e) {
        report.inCinemas = `skipped (${String(e)})`; // the film list still updates, just without the cinema marks
      }
      for (const cat of ['Movies', 'TV shows', 'Books'] as const) {
        try {
          report[cat] = await replace(db, cat, 'wikipedia', rows.filter((r) => r.category === cat), ids, cinema);
        } catch (e) {
          report[cat] = `kept yesterday's list (${String(e)})`;
        }
      }
    }],
    ['listenbrainz', async () => {
      const rows = (await fromListenBrainz()).slice(0, KEEP);
      const ids = await saveTitles(db, rows);
      report.Albums = await replace(db, 'Albums', 'listenbrainz', rows, ids);
    }],
  ];
  for (const [name, run] of jobs) {
    try {
      await run();
    } catch (e) {
      report[name] = `failed, kept yesterday's lists: ${String(e)}`;
      console.error('trending-refresh', name, String(e));
    }
  }
}

/** Descriptions for trending titles that lack a fresh one (the 05:47 run). Stops before the time limit. */
async function describeTrending(db: Db, report: Record<string, string | number>) {
  const { data: rows } = await db.from('world_trending')
    .select('rank, titles!inner(id, wikidata_id, musicbrainz_id, title_descriptions(summary, fetched_at, v))')
    .order('rank');
  type D = { summary: string; fetched_at: string; v: number };
  type Row = { titles: DescTitle & { title_descriptions: D | D[] | null } };
  const seen = new Set<number>();
  const todo = ((rows ?? []) as unknown as Row[])
    .map((r) => r.titles)
    .filter((t) => {
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      const d = Array.isArray(t.title_descriptions) ? t.title_descriptions[0] : t.title_descriptions;
      return !isFresh(d);
    })
    // Films, TV and books first (cheap), albums after (MusicBrainz is about one request a second).
    .sort((a, b) => Number(!a.wikidata_id) - Number(!b.wikidata_id))
    .map(({ id, wikidata_id, musicbrainz_id }) => ({ id, wikidata_id, musicbrainz_id }));
  report.needed = todo.length;
  try {
    report.described = await fetchDescriptions(db, todo, Date.now() + 120_000);
  } catch (e) {
    report.described = `stopped early: ${String(e)}`;
  }
}

/** Only redo the lists if the morning run didn't update them (the 08:47 and 11:47 runs). */
async function retryIfStale(db: Db, report: Record<string, string | number>) {
  const { data } = await db.from('world_trending').select('category, updated_at');
  const newest = new Map<string, number>();
  for (const r of data ?? []) newest.set(r.category, Math.max(newest.get(r.category) ?? 0, Date.parse(r.updated_at)));
  const cutoff = Date.now() - 20 * 3600_000;
  const stale = ['Movies', 'TV shows', 'Books', 'Albums'].filter((c) => (newest.get(c) ?? 0) < cutoff);
  if (!stale.length) { report.retry = 'not needed: lists are up to date'; return; }
  report.retry = `stale: ${stale.join(', ')}`;
  await refreshAll(db, report);
}

Deno.serve(async (req) => {
  const db = admin();
  // Only the daily database job may run this: it sends a secret that only the database knows.
  const { data: ok } = await db.rpc('check_trending_secret', { p_secret: req.headers.get('x-cron-secret') ?? '' });
  if (ok !== true) return new Response('forbidden', { status: 403 });
  const task = ((await req.json().catch(() => ({}))) as { task?: string }).task ?? 'all';

  const report: Record<string, string | number> = { ua: UA, task };
  try {
    if (task === 'describe') await describeTrending(db, report);
    else if (task === 'book-candidates') await refreshBookCandidates(db, report);
    else if (task === 'retry') await retryIfStale(db, report);
    else await refreshAll(db, report);
  } finally {
    await flushHealth(db);
  }
  console.log('trending-refresh', JSON.stringify(report));
  return new Response(JSON.stringify(report), { headers: { 'Content-Type': 'application/json' } });
});
