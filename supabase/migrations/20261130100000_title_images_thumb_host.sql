-- Wikipedia serves scaled free images from thumb.wikimedia.org (non-free ones stay on upload.wikimedia.org).
alter table public.title_descriptions drop constraint if exists title_descriptions_image_url_check;
alter table public.title_descriptions add constraint title_descriptions_image_url_check
  check (image_url is null or (image_url ~ '^https://(upload|thumb)\.wikimedia\.org/' and char_length(image_url) <= 500));
-- Titles saved without a picture since pictures were added: fetch once more with the wider rule.
update public.title_descriptions set v = 1 where v >= 2 and image_url is null and summary <> '';
