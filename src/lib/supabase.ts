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

/** The saved sign-in's renewal token, or the spare copy if the saved one is gone. */
function savedRefreshToken(): string | null {
  const saved = safe(() => localStorage.getItem(AUTH_KEY), null);
  const token = saved ? safe(() => (JSON.parse(saved) as { refresh_token?: string }).refresh_token ?? null, null) : null;
  return token ?? safe(() => localStorage.getItem(SPARE_KEY), null);
}

/**
 * Renew the sign-in by asking Supabase directly. The supabase-js library won't retry a renewal for a minute after
 * one fails (often the first attempt as the phone wakes, before its connection is back), and in that minute every
 * request goes out signed out ("permission denied"). Tries a few times over a few seconds.
 * Returns the new access token, or null. A renewal token the server turns down is forgotten.
 */
let renewing: Promise<string | null> | null = null;
export function renewSignIn(): Promise<string | null> {
  return (renewing ??= (async () => {
    try {
      const token = savedRefreshToken();
      if (!token || signingOut) return null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, attempt * 1500));
        let res: Response;
        try {
          res = await timedFetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
            method: 'POST',
            headers: { apikey: key!, 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: token }),
          });
        } catch {
          continue; // no connection yet: try again shortly
        }
        if (res.status >= 400 && res.status < 500) {
          // The server says this sign-in is over (signed out elsewhere, or too old): forget the spare.
          safe(() => localStorage.removeItem(SPARE_KEY), undefined);
          return null;
        }
        if (!res.ok) continue;
        const body = (await res.json()) as { access_token?: string; refresh_token?: string };
        if (!body.access_token || !body.refresh_token) return null;
        // Hand the new sign-in to supabase-js (saves it and tells the app, which reloads the person's data).
        const { data } = await supabase.auth.setSession({ access_token: body.access_token, refresh_token: body.refresh_token });
        return data.session?.access_token ?? null;
      }
      return null;
    } finally {
      setTimeout(() => { renewing = null; }, 0);
    }
  })());
}

// A request turned down for want of a sign-in (401), either with an expired one or none at all because the library
// couldn't renew it: renew it ourselves and send the request once more. Never the sign-in calls themselves, and
// never for someone who isn't signed in (no renewal token saved on the phone).
const authFetch: typeof fetch = async (input, init) => {
  const res = await timedFetch(input, init);
  if (res.status !== 401) return res;
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  if (href.includes('/auth/v1/') || signingOut || !savedRefreshToken()) return res;
  const headers = new Headers(init?.headers);
  const sent = headers.get('Authorization') ?? '';
  const token = await renewSignIn();
  if (!token || `Bearer ${token}` === sent) return res;
  headers.set('Authorization', `Bearer ${token}`);
  return timedFetch(input, { ...init, headers });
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
  if (!safe(() => localStorage.getItem(SPARE_KEY), null)) return false;
  return !!(await renewSignIn());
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
