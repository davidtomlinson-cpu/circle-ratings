-- Friends of friends: see who is in a friend's circle and ask them to join yours.
-- Everyone can hide their circle (profiles.share_circle, on by default).
alter table public.profiles add column share_circle boolean not null default true;

-- One request per pair and direction. A declined request stays, so the same person can't be asked again,
-- and the sender only ever sees "Invite sent".
create table public.circle_requests (
  from_id uuid not null references auth.users (id) on delete cascade,
  to_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'declined')),
  created_at timestamptz not null default now(),
  primary key (from_id, to_id),
  check (from_id <> to_id)
);
create index circle_requests_to_idx on public.circle_requests (to_id);
alter table public.circle_requests enable row level security; -- no policies: everything goes through the functions below
revoke all on public.circle_requests from anon, authenticated;

-- Once two people are in each other's circle, by request or invite code, any request between them is done.
create function private.clear_circle_requests() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.circle_requests
  where (from_id = new.owner_id and to_id = new.member_id) or (from_id = new.member_id and to_id = new.owner_id);
  return new;
end $$;
create trigger circle_clear_requests after insert on public.circle_members
for each row execute function private.clear_circle_requests();

-- A friend's circle, for someone in it. {shared: false} when they keep it to themselves.
-- status per person: me | in_circle | sent | asked_you | can_invite. A declined request reads as sent.
create function public.friend_circle(p_friend uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  people jsonb;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not private.in_circle(p_friend, uid) then raise exception 'Not in their circle' using hint = 'not_in_circle'; end if;
  if not (select share_circle from public.profiles where id = p_friend) then return jsonb_build_object('shared', false); end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'status', x.status) order by x.rank, lower(x.name)), '[]'::jsonb)
  into people
  from (
    select m.member_id as id,
           coalesce(nullif(p.display_name, ''), 'Someone') as name,
           case
             when m.member_id = uid then 'me'
             when private.in_circle(uid, m.member_id) then 'in_circle'
             when exists (select 1 from public.circle_requests r where r.from_id = m.member_id and r.to_id = uid and r.status = 'pending') then 'asked_you'
             when exists (select 1 from public.circle_requests r where r.from_id = uid and r.to_id = m.member_id) then 'sent'
             else 'can_invite' end as status,
           case when m.member_id = uid then 3 when private.in_circle(uid, m.member_id) then 2 else 1 end as rank
    from public.circle_members m join public.profiles p on p.id = m.member_id
    where m.owner_id = p_friend and m.member_id <> uid
  ) x;
  return jsonb_build_object('shared', true, 'people', people);
end $$;

-- Ask someone in a friend's (shared) circle to join yours. Returns the new status:
-- 'sent', 'joined' (they had already asked you, so you're now in each other's circle), 'in_circle'.
create function public.send_circle_request(p_to uuid) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if p_to = uid then raise exception 'That''s you' using hint = 'request_self'; end if;
  if private.in_circle(uid, p_to) then return 'in_circle'; end if;
  -- Only people you can actually see in a friend's circle.
  if not exists (
    select 1 from public.circle_members a
    join public.circle_members b on b.owner_id = a.owner_id
    join public.profiles f on f.id = a.owner_id
    where a.member_id = uid and private.in_circle(a.owner_id, uid) and b.member_id = p_to and f.share_circle
  ) then raise exception 'You can only invite people from a friend''s circle' using hint = 'request_not_allowed'; end if;
  -- They already asked you: that's a yes from both sides.
  if exists (select 1 from public.circle_requests where from_id = p_to and to_id = uid and status = 'pending') then
    insert into public.circle_members (owner_id, member_id) values (p_to, uid), (uid, p_to) on conflict do nothing;
    update public.notifications set read_at = coalesce(read_at, now()) where user_id = uid and actor_id = p_to and kind = 'circle_request';
    return 'joined';
  end if;
  if exists (select 1 from public.circle_requests where from_id = uid and to_id = p_to) then return 'sent'; end if;
  if (select count(*) from public.circle_requests where from_id = uid and status = 'pending') >= 20 then
    raise exception 'You have 20 invites waiting for an answer. Try again once some are answered.' using hint = 'request_limit';
  end if;
  insert into public.circle_requests (from_id, to_id) values (uid, p_to);
  insert into public.notifications (user_id, actor_id, kind) values (p_to, uid, 'circle_request');
  return 'sent';
end $$;

-- Requests waiting for my answer.
create function public.my_circle_requests() returns table (from_id uuid, name text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select r.from_id, coalesce(nullif(p.display_name, ''), 'Someone'), r.created_at
  from public.circle_requests r join public.profiles p on p.id = r.from_id
  where r.to_id = auth.uid() and r.status = 'pending'
  order by r.created_at desc;
$$;

-- Accept (join each other's circles; the sender is told "X joined your circle") or decline (the sender isn't told).
create function public.answer_circle_request(p_from uuid, p_accept boolean) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  sender text;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if not exists (select 1 from public.circle_requests where from_id = p_from and to_id = uid and status = 'pending') then
    raise exception 'That invite has already been answered' using hint = 'request_gone';
  end if;
  select coalesce(nullif(display_name, ''), 'Someone') into sender from public.profiles where id = p_from;
  if p_accept then
    insert into public.circle_members (owner_id, member_id) values (p_from, uid), (uid, p_from) on conflict do nothing;
  else
    update public.circle_requests set status = 'declined' where from_id = p_from and to_id = uid;
  end if;
  update public.notifications set read_at = coalesce(read_at, now()) where user_id = uid and actor_id = p_from and kind = 'circle_request';
  return sender;
end $$;

revoke all on function private.clear_circle_requests() from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array[
    'public.friend_circle(uuid)', 'public.send_circle_request(uuid)', 'public.my_circle_requests()',
    'public.answer_circle_request(uuid, boolean)'
  ] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
