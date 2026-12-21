-- Everyone on a family or extended family plan is in the owner's circle and in each other's.
-- Leaving the plan keeps the friendships; either person can still remove the other.

create function private.family_circle(p_owner uuid, p_member uuid) returns void
language sql volatile security definer set search_path = '' as $$
  insert into public.circle_members (owner_id, member_id)
  select a, b from (
    select p_owner as a, p_member as b
    union all select p_member, p_owner
    union all select p_member, f.member_id from public.family_slots f
      where f.owner_id = p_owner and f.member_id is not null and f.member_id <> p_member
    union all select f.member_id, p_member from public.family_slots f
      where f.owner_id = p_owner and f.member_id is not null and f.member_id <> p_member
  ) x
  where a <> b
  on conflict do nothing;
$$;
revoke all on function private.family_circle(uuid, uuid) from public, anon, authenticated;

create function private.family_joined_circle() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.member_id is not null and new.member_id is distinct from old.member_id then
    perform private.family_circle(new.owner_id, new.member_id);
    -- The owner already gets "joined your family plan"; drop the extra "joined your circle".
    delete from public.notifications
    where user_id = new.owner_id and actor_id = new.member_id and kind = 'joined' and created_at >= now();
  end if;
  return new;
end $$;
revoke all on function private.family_joined_circle() from public, anon, authenticated;
create trigger family_slots_circle after update of member_id on public.family_slots
for each row execute function private.family_joined_circle();

-- Existing families on an active plan. Run as the migration user, so no "joined your circle" notifications.
select private.family_circle(f.owner_id, f.member_id)
from public.family_slots f join public.subscriptions s on s.user_id = f.owner_id
where f.member_id is not null and s.expires_at > now() and s.tier in ('family', 'extended');
