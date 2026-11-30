import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { Cat } from '../data/types';
import { useApp, type TitleRow } from '../state/store';
import { supabase } from './supabase';

export type WorldRow = {
  key: string; rank: number; previousRank: number | null; score: number; source: 'wikipedia' | 'listenbrainz' | 'apple-books';
  releaseDate: string | null;
  /** Books: place in the Apple Books top-paid chart in each country, if on it. */
  chartUk: number | null; chartUs: number | null;
};

/**
 * Trending in the wider world this week, refreshed daily on the server: films and TV by English Wikipedia
 * page views, books by the UK and US Apple Books bestseller charts, albums by estimated ListenBrainz listeners.
 */
/** `inCinemas`: only trending films released in UK cinemas in the last 8 weeks (not streaming-only). */
export function useWorldTrending(cat: Cat | 'All' = 'All', limit = 30, inCinemas = false) {
  const learnTitles = useApp((s) => s.learnTitles);
  const [rows, setRows] = useState<WorldRow[]>([]);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // Only the latest request may update the screen: switching tabs quickly must never show an older tab's list.
  const latest = useRef(0);
  const shown = useRef('');
  const load = useCallback(async () => {
    const req = ++latest.current;
    const key = `${cat}|${limit}|${inCinemas}`;
    if (shown.current !== key) setRows([]); // a different tab: don't show the old tab's list while loading
    setLoading(true);
    const { data, error: e } = await supabase.rpc('world_trending', { p_category: cat === 'All' ? null : cat, p_limit: limit, p_in_cinemas: inCinemas });
    if (req !== latest.current) return;
    setLoading(false);
    setError(!!e);
    if (!data) return;
    const list = data as (Omit<TitleRow, 'source'> & {
      rank: number; previous_rank: number | null; score: number; source: WorldRow['source']; release_date: string | null; updated_at: string;
      chart_uk?: number | null; chart_us?: number | null;
    })[];
    learnTitles(list.map((r) => ({ id: r.id, key: r.key, category: r.category, title: r.title, creator: r.creator, year: r.year, source: r.key.includes(':') ? 'catalogue' : 'static' })));
    setUpdatedAt(list.reduce<string | null>((a, r) => (!a || r.updated_at > a ? r.updated_at : a), null));
    shown.current = `${cat}|${limit}|${inCinemas}`;
    setRows(list.map((r) => ({
      key: r.key, rank: r.rank, previousRank: r.previous_rank, score: Number(r.score), source: r.source, releaseDate: r.release_date,
      chartUk: r.chart_uk ?? null, chartUs: r.chart_us ?? null,
    })));
  }, [cat, limit, inCinemas, learnTitles]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));
  // Coming back to the app after a failed load: try again by itself.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active' && error) void load(); });
    return () => sub.remove();
  }, [error, load]);
  return { rows, updatedAt, loading, error, reload: load };
}

/** "NEW" if it wasn't on yesterday's list, otherwise places moved since then. */
export function worldMovement(r: WorldRow): string {
  if (r.previousRank == null) return 'NEW';
  const d = r.previousRank - r.rank;
  return d > 0 ? `▲ ${d}` : d < 0 ? `▼ ${-d}` : '–';
}

const compact = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);

/** Which bestseller charts a book is on, for its tags: ['UK', 'US'], ['UK'] ... */
export const chartMarkets = (r: WorldRow) => [r.chartUk != null && 'UK', r.chartUs != null && 'US'].filter((m): m is string => !!m);

/** "1.2M Wikipedia views", "about 640 listeners" or, for books, "No. 2 in the UK · No. 5 in the US". */
export const worldScore = (r: WorldRow) =>
  r.source === 'apple-books'
    ? [r.chartUk != null && `No. ${r.chartUk} in the UK`, r.chartUs != null && `No. ${r.chartUs} in the US`].filter(Boolean).join(' · ')
    : r.source === 'wikipedia' ? `${compact(r.score)} Wikipedia views` : `about ${compact(r.score)} listeners on ListenBrainz`;

/** "Out since 13 Nov" for the cinema list. */
export const releasedLine = (r: WorldRow) =>
  r.releaseDate ? `Out since ${new Date(`${r.releaseDate}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : 'In cinemas now';

/** "Updated today", "Updated yesterday", "Updated 3 days ago": so a list that has stopped refreshing shows it. */
export function updatedLine(iso: string | null, now = new Date()): string {
  if (!iso) return '';
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(now) - day(new Date(iso))) / 86400000);
  return days <= 0 ? 'Updated today' : days === 1 ? 'Updated yesterday' : `Updated ${days} days ago`;
}
