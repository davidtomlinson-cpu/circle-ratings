// Free-pass sign-up, called by sofaclub.online/pass/#CODE.
// Creates the account (or checks the password of an existing one) and uses one slot of the link
// to give that account permanent complimentary access. Links live in public.pass_links.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { admin } from '../_shared/admin.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json(405, { result: 'method_not_allowed' });
  let body: { code?: string; name?: string; email?: string; password?: string; check?: boolean };
  try { body = await req.json(); } catch { return json(400, { result: 'bad_request' }); }
  const code = String(body.code ?? '').trim().toUpperCase();
  const db = admin();

  const { data: link } = await db.from('pass_links').select('active, uses, max_uses').eq('code', code).maybeSingle();
  if (!link || !link.active) return json(200, { result: 'invalid' });
  if (body.check) return json(200, { result: link.uses < link.max_uses ? 'ok' : 'full' });
  if (link.uses >= link.max_uses) return json(200, { result: 'full' });

  const name = String(body.name ?? '').trim().slice(0, 60);
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  if (!name || !EMAIL.test(email) || password.length < 8) return json(400, { result: 'bad_request' });

  // New account: confirmed straight away, since the private link stands in for the email check.
  let userId: string | null = null;
  let existing = false;
  const made = await db.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name } });
  if (made.data.user) userId = made.data.user.id;
  else if (/already|registered|exists/i.test(made.error?.message ?? '')) {
    // Existing account: only grant if they prove it's theirs with the right password.
    const anon = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { auth: { persistSession: false } });
    const signedIn = await anon.auth.signInWithPassword({ email, password });
    if (!signedIn.data.user) return json(200, { result: 'wrong_password' });
    userId = signedIn.data.user.id;
    existing = true;
  } else if (/password/i.test(made.error?.message ?? '')) return json(200, { result: 'weak_password', message: made.error?.message });
  else return json(500, { result: 'error' });

  // Someone already paying through a store keeps being charged by the store, so tell them to cancel.
  const { data: sub } = await db.from('subscriptions').select('store, will_renew, expires_at').eq('user_id', userId).maybeSingle();
  const paying = !!sub && ['app_store', 'play_store'].includes(sub.store) && sub.will_renew && new Date(sub.expires_at) > new Date();

  const { data: result, error } = await db.rpc('redeem_pass_link', { p_code: code, p_user: userId });
  if (error) return json(500, { result: 'error' });
  return json(200, { result, existing, paying, store: paying ? sub!.store : null });
});
