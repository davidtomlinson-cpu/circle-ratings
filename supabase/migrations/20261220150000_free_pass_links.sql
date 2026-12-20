-- Free-pass links: a private sign-up link (sofaclub.online/pass/#CODE) that creates an account
-- and gives it permanent complimentary access. Each link has a cap and can be switched off.
-- Only the service role (the free-pass edge function) touches these tables.
create table public.pass_links (
  code text primary key,
  label text not null default '',
  max_uses int not null default 20 check (max_uses >= 0),
  uses int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.pass_redemptions (
  code text not null references public.pass_links (code),
  user_id uuid not null references auth.users (id) on delete cascade,
  redeemed_at timestamptz not null default now(),
  primary key (code, user_id)
);
alter table public.pass_links enable row level security;
alter table public.pass_redemptions enable row level security;
revoke all on public.pass_links, public.pass_redemptions from anon, authenticated;

-- Atomically use one slot of a link and give the user a permanent comp pass.
-- Returns: 'granted', 'already' (this user already used this link), 'invalid', 'full'.
create function public.redeem_pass_link(p_code text, p_user uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare l public.pass_links;
begin
  select * into l from public.pass_links where code = p_code for update;
  if not found or not l.active then return 'invalid'; end if;
  if exists (select 1 from public.pass_redemptions where code = p_code and user_id = p_user) then return 'already'; end if;
  if l.uses >= l.max_uses then return 'full'; end if;
  insert into public.pass_redemptions (code, user_id) values (p_code, p_user);
  update public.pass_links set uses = uses + 1 where code = p_code;
  insert into public.subscriptions (user_id, tier, period, store, product_id, in_trial, will_renew, billing_issue, expires_at, sandbox, updated_at)
  values (p_user, 'extended', 'year', 'comp', 'complimentary', false, true, false, '2099-12-31', false, now())
  on conflict (user_id) do update set tier = 'extended', period = 'year', store = 'comp', product_id = 'complimentary',
    in_trial = false, will_renew = true, billing_issue = false, expires_at = '2099-12-31', sandbox = false, updated_at = now();
  return 'granted';
end $$;
revoke execute on function public.redeem_pass_link(text, uuid) from public, anon, authenticated;
grant execute on function public.redeem_pass_link(text, uuid) to service_role;
