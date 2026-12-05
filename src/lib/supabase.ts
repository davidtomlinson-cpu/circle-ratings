import './session-storage';
import { createClient } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
if (!url || !key) throw new Error('Missing EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env');

// A request on a phone can stall for ever (signal drops, app backgrounded mid-request). Give every call a
// deadline so screens show an error with a retry instead of loading for good. Server functions get longer.
const timedFetch: typeof fetch = (input, init) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  const ms = href.includes('/functions/v1/') ? 45000 : 20000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const outer = init?.signal;
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
};

// After a night in the background the sign-in token has expired, and the first request on waking can go out
// before the app has renewed it (the server answers 401). Renew it once and send the request again, so the
// screen loads instead of showing an error until the app is restarted.
let renewing: Promise<string | null> | null = null;
const renewToken = () =>
  (renewing ??= supabase.auth.refreshSession()
    .then(({ data }) => data.session?.access_token ?? null)
    .catch(() => null)
    .finally(() => { setTimeout(() => { renewing = null; }, 0); }));

const authFetch: typeof fetch = async (input, init) => {
  const res = await timedFetch(input, init);
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  const headers = new Headers(init?.headers);
  const sent = headers.get('Authorization') ?? '';
  // Only data and server-function calls made as a signed-in user; never the sign-in calls themselves.
  if (res.status !== 401 || href.includes('/auth/v1/') || !sent.startsWith('Bearer ') || sent === `Bearer ${key}`) return res;
  const token = await renewToken();
  if (!token || `Bearer ${token}` === sent) return res;
  headers.set('Authorization', `Bearer ${token}`);
  return timedFetch(input, { ...init, headers });
};

// A spare copy of the sign-in, so a phone that drops it (we've seen this happen while the server still had the
// sign-in as valid) can quietly restore it instead of sending the person back to the sign-in screen. Kept in the
// same on-device storage as the sign-in itself, and deleted when the person signs out.
const AUTH_KEY = `sb-${new URL(url).hostname.split('.')[0]}-auth-token`; // supabase-js's own default name: unchanged
const SPARE_KEY = 'sofaclub-auth-spare';
let signingOut = false;
const safe = <T,>(fn: () => T, fallback: T) => { try { return fn(); } catch { return fallback; } };
const authStorage = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => {
    localStorage.setItem(k, v);
    if (k !== AUTH_KEY) return;
    const token = safe(() => (JSON.parse(v) as { refresh_token?: string }).refresh_token, undefined);
    if (token) safe(() => localStorage.setItem(SPARE_KEY, token), undefined);
  },
  removeItem: (k: string) => {
    localStorage.removeItem(k);
    if (k === AUTH_KEY && signingOut) safe(() => localStorage.removeItem(SPARE_KEY), undefined);
  },
};

/** Sign out because the person asked to (keeps no spare copy). */
export async function signOut(options?: { scope: 'local' | 'global' | 'others' }) {
  signingOut = true;
  safe(() => localStorage.removeItem(SPARE_KEY), undefined);
  try {
    return await supabase.auth.signOut(options);
  } finally {
    signingOut = false;
  }
}

/**
 * The sign-in disappeared from the phone but the person didn't sign out: try the spare copy.
 * Returns true if they're signed back in. A spare the server turns down is deleted; if the server
 * can't be reached, the spare is kept to try again later.
 */
export async function restoreSignIn(): Promise<boolean> {
  const token = safe(() => localStorage.getItem(SPARE_KEY), null);
  if (!token) return false;
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: token });
  if (data.session) return true;
  const status = (error as { status?: number } | null)?.status ?? 0;
  if (status >= 400 && status < 500) safe(() => localStorage.removeItem(SPARE_KEY), undefined);
  return false;
}

export const supabase = createClient(url, key, {
  global: { fetch: authFetch },
  auth: {
    storage: authStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

// Only refresh tokens while the app is in the foreground (recommended for mobile).
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') supabase.auth.startAutoRefresh();
    else supabase.auth.stopAutoRefresh();
  });
}

/** Turn a Supabase/Postgres error into a sentence we can show. */
export function friendlyError(e: { message?: string; hint?: string; code?: string } | null | undefined) {
  if (!e) return '';
  if (e.hint === 'subscription_required') return 'Your plan has ended. Choose a plan to keep rating.';
  if (e.message?.includes('Invalid login credentials')) return 'That email and password don’t match.';
  if (e.message?.includes('User already registered')) return 'There’s already an account with that email. Try signing in.';
  if (e.message?.includes('Email not confirmed')) return 'Confirm your email first. Check your inbox for the link.';
  if (e.message?.includes('Failed to fetch') || e.message?.includes('Network request failed')) return 'Can’t reach the server. Check your connection.';
  return e.message ?? 'Something went wrong.';
}
