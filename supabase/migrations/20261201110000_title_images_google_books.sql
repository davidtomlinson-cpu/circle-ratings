-- Book covers from Google Books (books.google.com/books/content?id=<volume>...) as well.
alter table public.title_descriptions drop constraint if exists title_descriptions_image_url_check;
alter table public.title_descriptions add constraint title_descriptions_image_url_check
  check (image_url is null or (char_length(image_url) <= 500 and (
    image_url ~ '^https://(upload|thumb)\.wikimedia\.org/'
    or image_url ~ '^https://covers\.openlibrary\.org/b/id/[0-9]+-[SML]\.jpg$'
    or image_url ~ '^https://books\.google\.com/books/content\?id=[A-Za-z0-9_-]{6,20}&printsec=frontcover&img=1&zoom=1&fife=w400$')));
-- Books still without a picture: look once more, now with Google Books first.
update public.title_descriptions d set v = 1
from public.titles t where t.id = d.title_id and t.category = 'Books' and d.image_url is null;
