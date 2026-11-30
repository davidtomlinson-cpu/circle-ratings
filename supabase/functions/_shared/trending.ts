// Pure helpers for "Trending this week" from outside sources. No network here, so it can be tested with Node.
//   Films, TV, books: Wikipedia page views (most-read English Wikipedia articles each day), via Wikidata.
//   Albums: ListenBrainz weekly plays, turned into an estimate of how many different people played each album,
//   via MusicBrainz release groups.
// Both are public domain (CC0) data.

/** One day's answer from the Wikimedia "top articles" API. */
export type WikiTopDay = { items?: { articles?: { article: string; views: number }[] }[] };

// Pages that are never a film, series or book. Article titles with a colon are fine ("Ramayana: Part 1"),
// so only these namespaces are skipped.
const NAMESPACES = /^(Special|Wikipedia|File|Portal|Help|Category|Template|Talk|User|Draft|Module|MediaWiki|Book|TimedText|Main_Page$)/i;
const NOT_A_WORK = /^(List_of_|Deaths_in_|Lists_of_|\d{4}_in_)/;

/** Add up a week of daily top lists: article title (with spaces) and total views, most viewed first. */
export function sumWikiViews(days: WikiTopDay[]): { title: string; views: number }[] {
  const total = new Map<string, number>();
  for (const d of days) {
    for (const a of d.items?.[0]?.articles ?? []) {
      if (NAMESPACES.test(a.article) || NOT_A_WORK.test(a.article) || a.article === 'Main_Page') continue;
      total.set(a.article, (total.get(a.article) ?? 0) + a.views);
    }
  }
  return [...total.entries()]
    .map(([t, views]) => ({ title: t.replace(/_/g, ' '), views }))
    .sort((a, b) => b.views - a.views);
}

/** One row from ListenBrainz /1/stats/sitewide/release-groups. */
export type ListenRow = { release_group_mbid?: string | null; release_group_name?: string; artist_name?: string; listen_count: number };

/** ListenBrainz lists an album once per edition: merge them by release group, most played first. */
export function mergeListens(rows: ListenRow[]): { mbid: string; listens: number }[] {
  const total = new Map<string, number>();
  for (const r of rows) {
    if (!r.release_group_mbid) continue;
    total.set(r.release_group_mbid, (total.get(r.release_group_mbid) ?? 0) + r.listen_count);
  }
  return [...total.entries()].map(([mbid, listens]) => ({ mbid, listens })).sort((a, b) => b.listens - a.listens);
}

/** Keep the first `n` of each category, preserving order (already ranked). */
export function topPerCategory<T extends { category: string }>(rows: T[], n: number): T[] {
  const seen = new Map<string, number>();
  return rows.filter((r) => {
    const k = (seen.get(r.category) ?? 0) + 1;
    seen.set(r.category, k);
    return k <= n;
  });
}

/** Dates (UTC) for the last `days` complete days, newest first, as Wikimedia API path parts "YYYY/MM/DD". */
export function lastDays(days: number, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = 1; i <= days; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    out.push(`${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`);
  }
  return out;
}

/** ListenBrainz all-time popularity of an album: total plays and how many different people played it. */
export type Popularity = { release_group_mbid: string; total_listen_count: number | null; total_user_count: number | null };

/**
 * Raw play counts let a few superfans swamp the chart (one band's fans can fill the top 20).
 * Instead estimate how many different people played each album this week:
 *   weekly plays ÷ average plays per listener (all-time plays ÷ all-time listeners).
 * All-time totals lag a few days, so a brand-new album can come out higher than its all-time listeners:
 * cap it there.
 */
export function estimateListeners(weekly: { mbid: string; listens: number }[], pop: Popularity[]): { mbid: string; listeners: number }[] {
  const byId = new Map(pop.map((p) => [p.release_group_mbid, p]));
  return weekly
    .map((w) => {
      const p = byId.get(w.mbid);
      const users = p?.total_user_count ?? 0;
      const plays = p?.total_listen_count ?? 0;
      if (!users || !plays) return { mbid: w.mbid, listeners: 0 };
      return { mbid: w.mbid, listeners: Math.round(Math.min(users, (w.listens * users) / plays)) };
    })
    .filter((x) => x.listeners > 0)
    .sort((a, b) => b.listeners - a.listeners);
}

// ---- "In cinemas" -------------------------------------------------------------

/** One Wikidata publication date (P577) for a film, with its place qualifier (P291) if any. */
export type FilmDate = { date: string; place: string | null };

const UK = 'Q145';
const US = 'Q30';

/**
 * The film's UK cinema release date (YYYY-MM-DD), or null if we can't tell.
 * Prefers a date marked United Kingdom, then United States (UK releases are usually close), then, if no
 * date has a place at all, the earliest date. Dates tied to other places (festivals, other countries) are ignored.
 */
export function ukRelease(dates: FilmDate[]): string | null {
  const day = (d: FilmDate) => d.date.replace(/^\+/, '').slice(0, 10);
  const pick = (place: string) => dates.filter((d) => d.place === place).map(day).sort()[0] ?? null;
  const uk = pick(UK) ?? pick(US);
  if (uk) return uk;
  if (dates.length && dates.every((d) => !d.place)) return dates.map(day).sort()[0];
  return null;
}

/** "In cinemas" = released in the last 8 weeks, and not yet in the future. Streaming-only films are excluded elsewhere. */
export function inCinemas(release: string | null, now = new Date(), weeks = 8): boolean {
  if (!release || !/^\d{4}-\d{2}-\d{2}$/.test(release)) return false;
  const t = Date.parse(`${release}T00:00:00Z`);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return t <= today && today - t <= weeks * 7 * 86400000;
}

// ---- Books by weekly Wikipedia views --------------------------------------------

type TitleMove = { from: string; to: string };

/**
 * Wikipedia's query API rewrites titles (normalising "the_hunger games" → "The Hunger Games", following
 * redirects). Map each title we asked about to the page it ended up on.
 */
export function resolveTitles(asked: string[], normalized: TitleMove[] = [], redirects: TitleMove[] = []): Map<string, string> {
  const norm = new Map(normalized.map((m) => [m.from, m.to]));
  const redir = new Map(redirects.map((m) => [m.from, m.to]));
  const out = new Map<string, string>();
  for (const a of asked) {
    const n = norm.get(a) ?? a;
    out.set(a, redir.get(n) ?? n);
  }
  return out;
}

/** Total of a page's daily views (days with no figure yet count as 0). */
export const sumDays = (days: Record<string, number | null> | undefined) =>
  Object.values(days ?? {}).reduce<number>((t, v) => t + (v ?? 0), 0);

/**
 * How a page's readership this week compares with its usual week. `days` is Wikipedia's daily views (date ->
 * views, null where not counted yet). The last `recent` days are "this week"; the days before are "usual",
 * scaled to a week. Lift above about 2 means people are suddenly reading about it (a film, a prize, news).
 */
export function viewLift(days: Record<string, number | null> | undefined, recent = 7): { last: number; usual: number; lift: number } {
  const dates = Object.keys(days ?? {}).sort();
  const val = (d: string) => days![d] ?? 0;
  const lastDates = dates.slice(-recent);
  const before = dates.slice(0, -recent);
  const last = lastDates.reduce((t, d) => t + val(d), 0);
  const usual = before.length ? (before.reduce((t, d) => t + val(d), 0) / before.length) * recent : 0;
  return { last, usual, lift: last / Math.max(usual, 1) };
}

/** A Wikipedia article title from its URL ("…/wiki/Orbital_(novel)" → "Orbital (novel)"). */
export const articleFromUrl = (url: string) => decodeURIComponent(url.split('/wiki/')[1] ?? '').replace(/_/g, ' ');

// ---- Books: Apple Books top-paid charts, UK and US -----------------------------

/**
 * A chart title as people know it: Apple adds series and marketing notes ("Sunrise on the Reaping (A Hunger
 * Games Novel)", "Pachinko (National Book Award Finalist)", "Nightshade: A Novel").
 */
export function cleanChartTitle(name: string): string {
  let t = name.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) t = t.replace(/\s*[([][^()[\]]*[)\]]\s*$/, '').trim();
  // ": A Novel", ": A Jack Reacher Novel", " - A Thriller" (up to four words between).
  t = t.replace(/\s*[:\-\u2013\u2014]\s*(a|an)\s+(?:[\p{L}'.]+\s+){0,4}(novel|thriller|memoir|mystery|romance|novella)\s*$/iu, '').trim();
  return t || name.trim();
}

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Surnames in a chart's author credit ("Lee Child & Andrew Child", "James Patterson and Nancy Allen"). */
export function surnames(author: string): string[] {
  return author.split(/\s*(?:&|,| and | with )\s*/i).map((a) => plain(a).split(' ').pop() ?? '').filter((w) => w.length > 1);
}

/** Does a Wikidata book match a chart entry? Same title (a subtitle may differ) and an author surname in common. */
export function sameBook(chart: { title: string; author: string }, wd: { title: string; creator: string }): boolean {
  const a = plain(cleanChartTitle(chart.title));
  const b = plain(wd.title);
  if (!a || !b) return false;
  const titleOk = a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
  const creator = ` ${plain(wd.creator)} `;
  return titleOk && surnames(chart.author).some((s) => creator.includes(` ${s} `));
}

/**
 * The same book on both charts can be two editions with different Apple ids: this key (cleaned title and author
 * surnames) treats them as one book.
 */
export const chartBookKey = (b: { title: string; author: string }) =>
  `${plain(cleanChartTitle(b.title))}|${[...surnames(b.author)].sort().join(',')}`;

export type ChartPlace = { title_id: number; market: 'UK' | 'US'; rank: number };
export type BlendedBook = { title_id: number; chart_uk: number | null; chart_us: number | null; score: number };

/**
 * One list from the two charts, UK first: UK 1, US 1, UK 2, US 2 ... A book on both charts takes its better
 * place and is tagged with both. `score` is that place (lower is higher on the list).
 */
export function blendCharts(places: ChartPlace[], keep = 50): BlendedBook[] {
  const out = new Map<number, BlendedBook>();
  for (const p of places) {
    const b = out.get(p.title_id) ?? { title_id: p.title_id, chart_uk: null, chart_us: null, score: Infinity };
    if (p.market === 'UK') b.chart_uk = Math.min(b.chart_uk ?? Infinity, p.rank);
    else b.chart_us = Math.min(b.chart_us ?? Infinity, p.rank);
    b.score = Math.min(b.score, p.market === 'UK' ? p.rank * 2 - 1 : p.rank * 2);
    out.set(p.title_id, b);
  }
  return [...out.values()].sort((x, y) => x.score - y.score).slice(0, keep);
}
