-- Trending books from what people are buying: Apple Books' top-paid charts for the UK and the US, refreshed daily.
-- Each book on the list is tagged with its place in each chart (chart_uk, chart_us).

-- Books on a chart with no Wikipedia/Wikidata entry get a title of their own (key 'ap:<Apple id>').
alter type public.title_source add value if not exists 'chart';

alter table public.world_trending
  add column if not exists chart_uk smallint check (chart_uk between 1 and 200),
  add column if not exists chart_us smallint check (chart_us between 1 and 200);
alter table public.world_trending drop constraint if exists world_trending_source_check;
alter table public.world_trending add constraint world_trending_source_check
  check (source = any (array['wikipedia', 'listenbrainz', 'apple-books']));

create or replace function private.replace_world_trending(p_category public.title_category, p_source text, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  n int;
begin
  create temp table prev on commit drop as
    select title_id, rank from public.world_trending where category = p_category;
  delete from public.world_trending where category = p_category;
  insert into public.world_trending (category, rank, title_id, score, previous_rank, source, in_cinemas, release_date, chart_uk, chart_us)
  select p_category, e.ord::int, (e.r->>'title_id')::bigint, (e.r->>'score')::bigint, p.rank, p_source,
         coalesce((e.r->>'in_cinemas')::boolean, false), (e.r->>'release_date')::date,
         (e.r->>'chart_uk')::smallint, (e.r->>'chart_us')::smallint
  from jsonb_array_elements(p_rows) with ordinality as e(r, ord)
  left join prev p on p.title_id = (e.r->>'title_id')::bigint
  where e.ord <= 100;
  get diagnostics n = row_count;
  drop table prev;
  return n;
end $$;

-- Same list as before, plus each book's chart places (older app versions ignore the extra columns).
drop function if exists public.world_trending(public.title_category, integer, boolean);
create function public.world_trending(p_category public.title_category default null, p_limit integer default 20, p_in_cinemas boolean default false)
returns table(id bigint, key text, category public.title_category, title text, creator text, year text, rank integer, previous_rank integer,
              score bigint, source text, updated_at timestamptz, release_date date, chart_uk smallint, chart_us smallint)
language sql
stable security definer
set search_path to ''
as $$
  select t.id, t.key, w.category, t.title, t.creator, t.year,
         -- The cinema list is numbered on its own, and has no day-to-day movement.
         case when p_in_cinemas then (row_number() over (order by w.rank))::int else w.rank end,
         case when p_in_cinemas then null else w.previous_rank end,
         w.score, w.source, w.updated_at, w.release_date, w.chart_uk, w.chart_us
  from public.world_trending w join public.titles t on t.id = w.title_id
  where (p_category is null or w.category = p_category)
    and (not p_in_cinemas or (w.category = 'Movies' and w.in_cinemas))
  order by w.rank, w.category
  limit least(greatest(p_limit, 1), 100);
$$;
revoke execute on function public.world_trending(public.title_category, integer, boolean) from public, anon;
grant execute on function public.world_trending(public.title_category, integer, boolean) to authenticated;

-- Today's charts, as Apple gives them. Written by the trending job (service role) only.
create table if not exists public.book_chart_entries (
  market text not null check (market in ('UK', 'US')),
  rank smallint not null check (rank between 1 and 200),
  apple_id text not null check (apple_id ~ '^[0-9]{1,20}$'),
  title text not null check (char_length(title) between 1 and 300),
  author text not null default '' check (char_length(author) <= 300),
  release_date date,
  title_id bigint references public.titles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (market, rank)
);
alter table public.book_chart_entries enable row level security;
revoke all on public.book_chart_entries from anon, authenticated;

-- Which Wikidata book each Apple book is (null: checked, none found). Rechecked after 30 days.
create table if not exists public.book_chart_matches (
  apple_id text primary key check (apple_id ~ '^[0-9]{1,20}$'),
  wikidata_id text check (wikidata_id ~ '^Q[0-9]+$'),
  checked_at timestamptz not null default now()
);
alter table public.book_chart_matches enable row level security;
revoke all on public.book_chart_matches from anon, authenticated;

-- The 04:47 job now builds the Books list from the charts; the Wikipedia book candidates are no longer used.
do $$ begin perform cron.unschedule('world-trending-book-candidates'); exception when others then null; end $$;
select cron.schedule('world-trending-book-charts', '47 4 * * *', $$select private.refresh_world_trending('book-charts')$$);
drop table if exists public.book_candidates;
