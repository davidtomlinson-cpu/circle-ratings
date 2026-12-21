-- New enum values must be committed before use, so they get their own migration.
alter type public.notification_kind add value if not exists 'circle_request';
