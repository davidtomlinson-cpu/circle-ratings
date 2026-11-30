-- Book covers from Open Library (covers.openlibrary.org/b/id/<id>-L.jpg) for books with no Wikipedia picture.
alter table public.title_descriptions drop constraint if exists title_descriptions_image_url_check;
alter table public.title_descriptions add constraint title_descriptions_image_url_check
  check (image_url is null or (char_length(image_url) <= 500 and (
    image_url ~ '^https://(upload|thumb)\.wikimedia\.org/'
    or image_url ~ '^https://covers\.openlibrary\.org/b/id/[0-9]+-[SML]\.jpg$')));
-- Books saved without a picture: look once more, now with Open Library as a fallback.
update public.title_descriptions d set v = 1
from public.titles t where t.id = d.title_id and t.category = 'Books' and d.image_url is null;
