import { useEffect, useState } from 'react';
import { supabase } from './supabase';

export type Description = { summary: string | null; url: string | null; image: string | null };

// Kept for the session so going back and forth between titles doesn't refetch.
const memo = new Map<string, Description | null>();

/**
 * A short description of a title: the opening of its English Wikipedia article and its lead image (poster,
 * cover), fetched (and cached on the server) by the catalogue function. null while loading or if there's none (e.g. titles people added themselves).
 */
export function useDescription(key: string): { description: Description | null; loading: boolean } {
  const [result, setResult] = useState<{ key: string; d: Description | null } | null>(memo.has(key) ? { key, d: memo.get(key)! } : null);
  const custom = key.startsWith('C#');

  useEffect(() => {
    if (custom || memo.has(key)) return;
    let live = true;
    void supabase.functions.invoke('catalogue', { body: { action: 'describe', key } }).then(({ data, error }) => {
      const ok = !error && (data?.summary || data?.image);
      const d = ok ? { summary: data.summary ? String(data.summary) : null, url: data.url ? String(data.url) : null, image: data.image ? String(data.image) : null } : null;
      if (!error) memo.set(key, d); // don't remember failures: try again next time
      if (live) setResult({ key, d });
    });
    return () => { live = false; };
  }, [key, custom]);

  const done = custom || result?.key === key || memo.has(key);
  return { description: memo.get(key) ?? (result?.key === key ? result.d : null), loading: !done };
}

/** Album cover from the Cover Art Archive (MusicBrainz), for albums whose Wikipedia article has no picture. */
export const albumCover = (key: string) =>
  key.startsWith('mb:') ? `https://coverartarchive.org/release-group/${key.slice(3)}/front-500` : null;

/** UK "where to watch" search on JustWatch, for films and TV. */
export const whereToWatch = (title: string) => `https://www.justwatch.com/uk/search?q=${encodeURIComponent(title)}`;
