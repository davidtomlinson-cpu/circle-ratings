-- Extra family places granted by hand to one account, on top of what its plan includes.
-- Store syncs upsert only the columns they know, so this survives renewals.
alter table public.subscriptions add column extra_places int not null default 0 check (extra_places between 0 and 90);
alter table public.family_slots drop constraint family_slots_slot_check;
alter table public.family_slots add constraint family_slots_slot_check check (slot between 1 and 99);

create or replace function private.access(uid uuid)
returns table (has_access boolean, source text, owner_id uuid, tier public.plan_tier, expires_at timestamptz)
language sql stable security definer set search_path = '' as $function$
  with own as (
    select 1 as prio, true, 'own'::text, s.user_id, s.tier, s.expires_at from public.subscriptions s
    where s.user_id = uid and s.expires_at > now()
  ), fam as (
    select 2 as prio, true, 'family'::text, s.user_id, s.tier, s.expires_at
    from public.family_slots f join public.subscriptions s on s.user_id = f.owner_id
    where f.member_id = uid and s.expires_at > now() and s.tier in ('family', 'extended')
      and f.slot < private.places(s.tier) + s.extra_places
  )
  select a.has_access, a.source, a.owner_id, a.tier, a.expires_at from (
    select * from own
    union all select * from fam
    union all select 3, false, 'none', null::uuid, null::public.plan_tier, null::timestamptz
  ) a (prio, has_access, source, owner_id, tier, expires_at)
  order by a.prio
  limit 1;
$function$;

create or replace function public.family_invite_preview(p_code text)
returns table (owner_name text, tier public.plan_tier, valid boolean, reason text, own_sub_active boolean)
language sql stable security definer set search_path = '' as $function$
  select coalesce(nullif(p.display_name, ''), 'Someone'), s.tier,
         (f.owner_id <> auth.uid() and f.member_id is null and s.expires_at > now() and s.tier <> 'individual'
          and f.slot < private.places(s.tier) + coalesce(s.extra_places, 0)
          and not exists (select 1 from public.family_slots x where x.member_id = auth.uid())),
         case
           when f.owner_id = auth.uid() then 'self'
           when f.member_id = auth.uid() then 'already_member'
           when exists (select 1 from public.family_slots x where x.member_id = auth.uid()) then 'in_other_family'
           when f.member_id is not null then 'used'
           when s.expires_at is null or s.expires_at <= now() or s.tier = 'individual' or f.slot >= private.places(s.tier) + coalesce(s.extra_places, 0) then 'plan_inactive'
           else 'ok' end,
         exists (select 1 from public.subscriptions o where o.user_id = auth.uid() and o.expires_at > now())
  from public.family_slots f
  join public.profiles p on p.id = f.owner_id
  left join public.subscriptions s on s.user_id = f.owner_id
  where f.code = upper(trim(p_code));
$function$;

create or replace function public.my_family()
returns table (slot smallint, code text, member_id uuid, member_name text, joined_at timestamptz, places int, active boolean, sent_at timestamptz)
language plpgsql security definer set search_path = '' as $function$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
  s public.subscriptions;
  n int;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  select * into s from public.subscriptions where user_id = uid;
  if s.user_id is null or s.tier = 'individual' then return; end if;
  n := private.places(s.tier) + s.extra_places;
  for i in 1 .. n - 1 loop
    loop
      begin
        insert into public.family_slots (owner_id, slot, code) values (uid, i, private.new_family_code()) on conflict (owner_id, slot) do nothing;
        exit;
      exception when unique_violation then
      end;
    end loop;
  end loop;
  return query
    select f.slot, f.code, f.member_id, coalesce(nullif(p.display_name, ''), 'Someone'), f.joined_at, n, s.expires_at > now(), f.sent_at
    from public.family_slots f left join public.profiles p on p.id = f.member_id
    where f.owner_id = uid and f.slot < n
    order by f.slot;
end $function$;
