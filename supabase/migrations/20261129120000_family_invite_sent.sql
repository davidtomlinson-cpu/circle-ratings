-- Family invitations: remember when the owner shared a code, so the slot can say "Invite sent · waiting to be accepted".
alter table public.family_slots add column if not exists sent_at timestamptz;

-- A new code (or removing a member) starts the slot afresh.
create or replace function public.reset_family_slot(p_slot smallint)
returns void language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
begin
  loop
    begin
      update public.family_slots set code = private.new_family_code(), member_id = null, joined_at = null, sent_at = null
      where owner_id = uid and slot = p_slot;
      exit;
    exception when unique_violation then
    end;
  end loop;
end $$;

-- Called by the app when the owner shares or copies a code.
create function public.mark_family_slot_sent(p_slot smallint)
returns void language sql security definer set search_path = '' as $$
  update public.family_slots set sent_at = now()
  where owner_id = (select auth.uid()) and slot = p_slot and member_id is null;
$$;
revoke all on function public.mark_family_slot_sent(smallint) from public, anon;
grant execute on function public.mark_family_slot_sent(smallint) to authenticated;

-- my_family gains sent_at (a new column at the end, so older app versions are unaffected).
drop function public.my_family();
create function public.my_family()
returns table (slot smallint, code text, member_id uuid, member_name text, joined_at timestamptz, places int, active boolean, sent_at timestamptz)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
  s public.subscriptions;
  n int;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  select * into s from public.subscriptions where user_id = uid;
  if s.user_id is null or s.tier = 'individual' then return; end if;
  n := private.places(s.tier);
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
end $$;
revoke all on function public.my_family() from public, anon;
grant execute on function public.my_family() to authenticated;
