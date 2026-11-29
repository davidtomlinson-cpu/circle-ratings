-- Let people rename friends in their own circle (e.g. two friends both called "Sam").
-- The nickname is private to the person who set it: it lives on their own circle row (owner_id = me).

alter table public.circle_members add column if not exists nickname text
  check (nickname is null or char_length(nickname) between 1 and 40);

-- Set or clear (empty = back to their own name) the name I see for someone in my circle.
create or replace function public.set_circle_nickname(p_member uuid, p_nickname text)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  v text := nullif(left(btrim(regexp_replace(coalesce(p_nickname, ''), '\s+', ' ', 'g')), 40), '');
begin
  update public.circle_members set nickname = v
  where owner_id = auth.uid() and member_id = p_member;
  if not found then raise exception 'not_in_circle'; end if;
end;
$$;
revoke all on function public.set_circle_nickname(uuid, text) from public, anon;
grant execute on function public.set_circle_nickname(uuid, text) to authenticated;

-- Circle list: my nickname for them wins; their own name comes back as real_name.
drop function if exists public.circle_overview();
create function public.circle_overview()
returns table(member_id uuid, name text, sees_mine boolean, i_see_theirs boolean, rated bigint, top_title_key text, joined_at timestamptz, real_name text)
language sql
stable security definer
set search_path to ''
as $$
  select m.member_id,
         coalesce(m.nickname, nullif(p.display_name, ''), 'Someone'),
         private.can_view(auth.uid(), m.member_id),
         private.can_view(m.member_id, auth.uid()),
         case when private.can_view(m.member_id, auth.uid()) then (select count(*) from public.ratings r where r.user_id = m.member_id) end,
         case when private.can_view(m.member_id, auth.uid()) then (
           select t.key from public.ratings r join public.titles t on t.id = r.title_id
           where r.user_id = m.member_id order by r.hearts desc, r.rated_at desc limit 1) end,
         m.created_at,
         coalesce(nullif(p.display_name, ''), 'Someone')
  from public.circle_members m join public.profiles p on p.id = m.member_id
  where m.owner_id = auth.uid()
  order by coalesce(m.nickname, p.display_name);
$$;
revoke all on function public.circle_overview() from public, anon;
grant execute on function public.circle_overview() to authenticated;

-- Notifications use my nickname for them too.
create or replace function public.my_notifications(p_limit integer default 50)
returns table(id bigint, kind public.notification_kind, actor_id uuid, actor_name text, title_key text, hearts smallint, body text, created_at timestamptz, read_at timestamptz)
language sql
stable security definer
set search_path to ''
as $$
  select n.id, n.kind, n.actor_id, coalesce(cm.nickname, nullif(p.display_name, ''), 'Someone'), t.key, n.hearts, n.body, n.created_at, n.read_at
  from public.notifications n
  join public.profiles p on p.id = n.actor_id
  left join public.circle_members cm on cm.owner_id = auth.uid() and cm.member_id = n.actor_id
  left join public.titles t on t.id = n.title_id
  where n.user_id = auth.uid()
  order by n.created_at desc
  limit least(greatest(p_limit, 1), 200);
$$;
