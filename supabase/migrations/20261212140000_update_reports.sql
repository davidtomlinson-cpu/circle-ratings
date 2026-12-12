-- Reports from phones whose over-the-air update failed to download or start, so we can see why
-- (the errors otherwise stay on the device). Written by the app as the signed-in user; nobody can read them
-- through the API, only from the database.
create table if not exists public.update_reports (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  app_version text check (char_length(app_version) <= 40),
  runtime text check (char_length(runtime) <= 80),
  update_id text check (char_length(update_id) <= 80),
  embedded boolean not null,
  emergency boolean not null,
  emergency_reason text check (char_length(emergency_reason) <= 2000),
  check_error text check (char_length(check_error) <= 2000),
  entries jsonb not null default '[]' check (jsonb_typeof(entries) = 'array' and octet_length(entries::text) <= 30000),
  created_at timestamptz not null default now()
);
create index if not exists update_reports_created on public.update_reports (created_at desc);

alter table public.update_reports enable row level security;
revoke all on public.update_reports from anon, authenticated;
grant insert (platform, app_version, runtime, update_id, embedded, emergency, emergency_reason, check_error, entries)
  on public.update_reports to authenticated;
create policy "Report my own update problems" on public.update_reports
  for insert to authenticated with check (user_id = auth.uid());
