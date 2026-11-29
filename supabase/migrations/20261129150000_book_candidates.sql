-- Trending books: Wikipedia's overall most-read list has only a handful of books, so books get their own
-- candidate list, refreshed daily at 04:47 UTC (task 'book-candidates'). The 05:17 run ranks every candidate by
-- a week of English Wikipedia views. If the Wikidata query fails, the last saved candidates are used.
create table public.book_candidates (
  wikidata_id text primary key,
  article text not null,          -- English Wikipedia article title
  source text not null,           -- 'recent' (new books) or 'catalogue' (books in SofaClub)
  updated_at timestamptz not null default now()
);
alter table public.book_candidates enable row level security; -- server only: no policies

select cron.schedule('world-trending-book-candidates', '47 4 * * *', $$select private.refresh_world_trending('book-candidates')$$);
