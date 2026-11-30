-- Pictures (poster, book cover, album cover) alongside descriptions. The image is the lead image of the
-- title's English Wikipedia article. `v` marks rows saved since pictures were added: older rows (v = 1)
-- count as stale, so each title is fetched once more to pick up its picture.
alter table public.title_descriptions add column if not exists image_url text
  check (image_url is null or (image_url ~ '^https://upload\.wikimedia\.org/' and char_length(image_url) <= 500));
alter table public.title_descriptions add column if not exists v smallint not null default 1;
