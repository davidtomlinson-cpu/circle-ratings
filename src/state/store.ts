// App state. The signed-in user's data lives in Supabase; this store is a local copy
// that updates optimistically and rolls back if the server refuses a change.
// The server is the authority on the rules (heart budget, worldwide eligibility, privacy).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { identify } from '../lib/billing';
import { friendlyError, supabase } from '../lib/supabase';
import { isStaticKey, type Custom } from '../data/model';
import type { Cat } from '../data/types';

export type Visibility = 'all' | 'some' | 'locked';
/** A row of the `titles` table, as the server sends it. */
export type TitleRow = { id?: number; key: string; category: string; title: string; creator: string; year: string; source: string };
const TITLE_COLS = 'id, key, category, title, creator, year, source';

/** Where a title's details live in the local `custom` map: custom titles by their short id, catalogue titles by full key. */
const customSlot = (key: string) => (key.startsWith('C#') ? key.slice(2) : key.includes(':') ? key : null);
function remember(custom: Custom, titleIds: Record<string, number>, t: TitleRow) {
  if (t.id) titleIds[t.key] = t.id;
  const slot = customSlot(t.key);
  if (slot) custom[slot] = { title: t.title, by: t.creator, year: t.year, cat: t.category as Cat };
}
/** True when we can show this title without asking the server. */
const pendingKeys = new Set<string>();
let pendingFlush: Promise<void> | null = null;
const known = (s: Pick<UserData, 'custom'>, key: string) => isStaticKey(key) || (customSlot(key) !== null && !!s.custom[customSlot(key)!]);
export type Access = {
  has_access: boolean;
  source: 'own' | 'family' | 'none';
  tier: 'individual' | 'family' | 'extended' | null;
  period: 'month' | 'year' | null;
  expires_at: string | null;
  in_trial: boolean;
  will_renew: boolean;
  billing_issue: boolean;
  store: 'app_store' | 'play_store' | 'test' | null;
  owner_name: string | null;
  own_sub_active: boolean;
};
export type Member = {
  id: string;
  name: string; // my nickname for them, if I set one, otherwise their own name
  realName: string; // the name they chose
  seesMine: boolean; // can they see my list (my privacy settings)
  iSee: boolean; // can I see their list (their privacy settings)
  rated: number | null; // only when I can see their list
  topKey: string | null;
};
type Settings = { contribute: boolean; notify: boolean; remind: boolean; circle: boolean };

type UserData = {
  userId: string | null;
  name: string;
  want: Record<string, 1 | 0>;
  my: Record<string, number>;
  rAt: Record<string, number>;
  fresh: Record<string, 1>; // rated from the watchlist → eligible for Loved worldwide
  custom: Custom;
  vis: Visibility;
  grants: Record<string, boolean>; // member id → can see my list (when vis = 'some')
  settings: Settings;
  circle: Member[];
  titleIds: Record<string, number>; // app key → titles.id
  access: Access | null; // what the server says about this user's plan (cached for offline starts)
};

type Ui = {
  ready: boolean; // auth state known
  loading: boolean; // fetching the user's data
  sheet: { open: boolean; key: string; val: number };
  toast: { key: string; val: number; id: number } | null;
  error: { msg: string; id: number; info?: boolean } | null;
  unread: number;
};

type Actions = {
  setSession: (userId: string | null) => Promise<void>;
  refresh: () => Promise<void>;
  refreshCircle: () => Promise<void>;
  refreshUnread: () => Promise<void>;
  refreshAccess: () => Promise<void>;
  removeMember: (id: string) => Promise<boolean>;
  /** Rename someone in my circle (only I see it). Empty goes back to their own name. */
  renameMember: (id: string, nickname: string) => Promise<boolean>;
  /** Remember title details that arrived from the server (search, trending, other people's lists). */
  learnTitles: (rows: TitleRow[]) => void;
  /** Fetch details for any of these keys we don't know yet. */
  ensureTitles: (keys: string[]) => Promise<void>;
  /** Make sure a catalogue search result is saved on the server; returns the key to use (or null on failure). */
  catalogueAdd: (key: string) => Promise<string | null>;
  toggleWant: (key: string, on?: boolean) => void;
  openSheet: (key: string) => void;
  setSheetVal: (val: number) => void;
  closeSheet: () => void;
  saveRating: () => void;
  addCustom: (title: string, cat: Cat, by?: string, year?: string) => string;
  setVis: (v: Visibility) => void;
  setGrant: (memberId: string, on: boolean) => void;
  setSetting: (k: keyof Settings, v: boolean) => void;
  setName: (name: string) => void;
  showError: (msg: string) => void;
  showNotice: (msg: string) => void;
  hideToast: () => void;
  hideError: () => void;
};

const EMPTY: UserData = {
  userId: null,
  name: '',
  want: {},
  my: {},
  rAt: {},
  fresh: {},
  custom: {},
  vis: 'all',
  grants: {},
  settings: { contribute: true, notify: true, remind: true, circle: true },
  circle: [],
  titleIds: {},
  access: null,
};

export type State = UserData & Ui & Actions;

export const useApp = create<State>()(
  persist(
    (set, get) => {
      /** Run a server write; on failure restore `undo` and tell the user. */
      async function write(run: () => PromiseLike<{ error: { message?: string; hint?: string } | null }>, undo: Partial<UserData>) {
        const { error } = await run();
        if (error) {
          set(undo);
          get().showError(friendlyError(error));
        }
        return !error;
      }
      const tid = (key: string) => get().titleIds[key];
      /** The server id for a title, looking it up if this screen got the title without one (e.g. from a Trending list). */
      const idFor = async (key: string): Promise<number | null> => {
        const known = tid(key);
        if (known) return known;
        const { data } = await supabase.from('titles').select(TITLE_COLS).eq('key', key).maybeSingle();
        if (!data) return null;
        get().learnTitles([data as TitleRow]);
        return (data as TitleRow).id ?? null;
      };

      return {
        ...EMPTY,
        ready: false,
        loading: false,
        sheet: { open: false, key: 'Movies#0', val: 0 },
        toast: null,
        error: null,
        unread: 0,

        setSession: async (userId) => {
          const prev = get().userId;
          if (!userId) {
            void identify(null);
            set({ ...EMPTY, ready: true, loading: false, unread: 0 });
            return;
          }
          // A different account on this device: drop the old copy first.
          if (prev && prev !== userId) set({ ...EMPTY });
          set({ userId });
          void identify(userId);
          // Know whether they've paid before showing anything, unless we have a cached answer for this user.
          if (!get().access) await get().refreshAccess();
          set({ ready: true });
          void get().refreshAccess();
          await get().refresh();
        },

        refresh: async () => {
          const uid = get().userId;
          if (!uid) return;
          set({ loading: true });
          const [titles, profile, want, ratings, circle, grants] = await Promise.all([
            // The fixed Top 50 / extra list and my own custom titles; catalogue titles come with my ratings and watchlist below.
            supabase.from('titles').select(TITLE_COLS).or(`source.in.(top50,extra),created_by.eq.${uid}`),
            supabase.from('profiles').select('display_name, visibility, contribute_worldwide, notify_circle, remind_billing, share_circle').eq('id', uid).single(),
            supabase.from('watchlist').select(`title_id, titles(${TITLE_COLS})`),
            supabase.from('ratings').select(`title_id, hearts, rated_at, from_watchlist, titles(${TITLE_COLS})`).eq('user_id', uid),
            supabase.rpc('circle_overview'),
            supabase.from('visibility_grants').select('viewer_id'),
          ]);
          const err = titles.error || profile.error || want.error || ratings.error || circle.error || grants.error;
          if (err) {
            set({ loading: false });
            get().showError(friendlyError(err));
            return;
          }
          // Start from the titles other screens have already looked up (Trending, search, friends' lists): this runs
          // again every time the sign-in is renewed, and dropping them would leave those rows on "Loading…".
          // A different account starts from empty (see setSession).
          const titleIds: Record<string, number> = { ...get().titleIds };
          const keyOf: Record<number, string> = {};
          const custom: Custom = { ...get().custom };
          const embedded = [...want.data, ...ratings.data].map((r) => (Array.isArray(r.titles) ? r.titles[0] : r.titles) as TitleRow | null);
          for (const t of [...(titles.data as TitleRow[]), ...embedded]) {
            if (!t?.id) continue;
            keyOf[t.id] = t.key;
            remember(custom, titleIds, t);
          }
          const my: Record<string, number> = {};
          const rAt: Record<string, number> = {};
          const fresh: Record<string, 1> = {};
          for (const r of ratings.data) {
            const k = keyOf[r.title_id];
            if (!k) continue;
            my[k] = r.hearts;
            rAt[k] = Date.parse(r.rated_at);
            if (r.from_watchlist) fresh[k] = 1;
          }
          const p = profile.data;
          set({
            loading: false,
            titleIds,
            custom,
            my,
            rAt,
            fresh,
            want: Object.fromEntries(want.data.filter((w) => keyOf[w.title_id]).map((w) => [keyOf[w.title_id], 1 as const])),
            name: p.display_name,
            vis: p.visibility as Visibility,
            settings: { contribute: p.contribute_worldwide, notify: p.notify_circle, remind: p.remind_billing, circle: p.share_circle },
            circle: toMembers(circle.data),
            grants: Object.fromEntries(grants.data.map((g) => [g.viewer_id, true])),
          });
          void get().refreshUnread();
        },

        refreshCircle: async () => {
          const { data, error } = await supabase.rpc('circle_overview');
          if (error) return get().showError(friendlyError(error));
          set({ circle: toMembers(data) });
        },

        refreshAccess: async () => {
          if (!get().userId) return;
          const { data, error } = await supabase.rpc('my_access').single();
          // On failure (e.g. offline) keep the cached answer rather than locking someone out.
          if (!error && data) set({ access: data as Access });
        },

        refreshUnread: async () => {
          const uid = get().userId;
          if (!uid) return;
          const { count } = await supabase
            .from('notifications')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', uid)
            .is('read_at', null);
          set({ unread: count ?? 0 });
        },

        removeMember: async (id) => {
          const prev = get().circle;
          set({ circle: prev.filter((m) => m.id !== id) });
          const { error } = await supabase.rpc('remove_from_circle', { p_member: id });
          if (error) {
            set({ circle: prev });
            get().showError(friendlyError(error));
            return false;
          }
          return true;
        },

        renameMember: async (id, nickname) => {
          const prev = get().circle;
          const clean = nickname.replace(/\s+/g, ' ').trim().slice(0, 40);
          set({ circle: prev.map((m) => (m.id === id ? { ...m, name: clean || m.realName || m.name } : m)) });
          const { error } = await supabase.rpc('set_circle_nickname', { p_member: id, p_nickname: clean });
          if (error) {
            set({ circle: prev });
            get().showError(friendlyError(error));
            return false;
          }
          return true;
        },

        learnTitles: (rows) => {
          if (!rows.length) return;
          set((s) => {
            const custom = { ...s.custom };
            const titleIds = { ...s.titleIds };
            for (const t of rows) remember(custom, titleIds, t);
            return { custom, titleIds };
          });
        },

        ensureTitles: (keys) => {
          // Collect keys from every screen/row that asks within a few milliseconds, then make one query.
          const s = get();
          for (const k of keys) if (k && !known(s, k)) pendingKeys.add(k);
          if (!pendingKeys.size) return Promise.resolve();
          pendingFlush ??= new Promise<void>((resolve) => setTimeout(async () => {
            const batch = [...pendingKeys].slice(0, 200);
            pendingKeys.clear();
            pendingFlush = null;
            const { data } = await supabase.from('titles').select(TITLE_COLS).in('key', batch);
            if (data) get().learnTitles(data as TitleRow[]);
            resolve();
          }, 30));
          return pendingFlush;
        },

        catalogueAdd: async (key) => {
          if (!key.includes(':') || get().titleIds[key]) return key;
          const { data, error } = await supabase.functions.invoke('catalogue', { body: { action: 'add', key } });
          const t = (data as { title?: TitleRow } | null)?.title;
          if (error || !t) {
            const status = (error as { context?: { status?: number } } | null)?.context?.status;
            get().showError(status === 503
              ? 'The film and book database is busy right now. Try again in a minute.'
              : 'Couldn’t add that title. Check your connection and try again.');
            return null;
          }
          get().learnTitles([t]);
          return t.key;
        },

        toggleWant: (key, on) => {
          const s = get();
          const next = on ?? !s.want[key];
          const prev = s.want;
          set({ want: { ...prev, [key]: next ? 1 : 0 } });
          void (async () => {
            const id = await idFor(key);
            if (!id) {
              set({ want: prev });
              return get().showError('Couldn’t find that title. Try again in a moment.');
            }
            void write(
              () => (next
                ? supabase.from('watchlist').upsert({ title_id: id }, { onConflict: 'user_id,title_id', ignoreDuplicates: true })
                : supabase.from('watchlist').delete().eq('title_id', id)),
              { want: prev },
            );
          })();
        },

        openSheet: (key) => set((s) => ({ sheet: { open: true, key, val: s.my[key] ?? 0 } })),
        setSheetVal: (val) => set((s) => (s.sheet.val === val ? s : { sheet: { ...s.sheet, val } })),
        closeSheet: () => set((s) => ({ sheet: { ...s.sheet, open: false } })),

        saveRating: () => {
          const s = get();
          const { key, val } = s.sheet;
          if (!val) return;
          const undo = { my: s.my, rAt: s.rAt, want: s.want, fresh: s.fresh };
          const want = { ...s.want };
          const fresh = { ...s.fresh };
          if (want[key]) fresh[key] = 1;
          delete want[key];
          set({ my: { ...s.my, [key]: val }, rAt: { ...s.rAt, [key]: Date.now() }, want, fresh, sheet: { ...s.sheet, open: false } });
          void (async () => {
            const id = await idFor(key);
            if (!id) {
              set(undo);
              return get().showError('Couldn’t find that title. Try again in a moment.');
            }
            const res = await supabase
              .from('ratings')
              .upsert({ title_id: id, hearts: val }, { onConflict: 'user_id,title_id' })
              .select('rated_at, from_watchlist')
              .single();
            if (res.error) {
              set(undo);
              return get().showError(friendlyError(res.error));
            }
            // Take the server's word on timing and worldwide eligibility.
            set((st) => ({
              rAt: { ...st.rAt, [key]: Date.parse(res.data.rated_at) },
              fresh: res.data.from_watchlist ? { ...st.fresh, [key]: 1 } : st.fresh,
              toast: { key, val, id: Date.now() },
            }));
          })();
        },

        addCustom: (title, cat, by = '', year = '') => {
          const local = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
          const key = `C#${local}`;
          const s = get();
          const undo = { custom: s.custom, want: s.want };
          set({ custom: { ...s.custom, [local]: { title, by, year, cat } }, want: { ...s.want, [key]: 1 } });
          void (async () => {
            const ins = await supabase
              .from('titles')
              .insert({ key, category: cat, title, creator: by, year, source: 'custom', created_by: s.userId })
              .select('id')
              .single();
            if (ins.error) {
              set(undo);
              return get().showError(friendlyError(ins.error));
            }
            set((st) => ({ titleIds: { ...st.titleIds, [key]: ins.data.id } }));
            await write(() => supabase.from('watchlist').insert({ title_id: ins.data.id }), { want: undo.want });
          })();
          return key;
        },

        setVis: (vis) => {
          const prev = get().vis;
          set({ vis });
          void write(() => supabase.from('profiles').update({ visibility: vis }).eq('id', get().userId!), { vis: prev }).then((ok) => { if (ok) void get().refreshCircle(); });
        },

        setGrant: (memberId, on) => {
          const prev = get().grants;
          set({ grants: { ...prev, [memberId]: on } });
          void write(
            () => (on
              ? supabase.from('visibility_grants').insert({ owner_id: get().userId!, viewer_id: memberId })
              : supabase.from('visibility_grants').delete().eq('viewer_id', memberId)),
            { grants: prev },
          ).then((ok) => { if (ok) void get().refreshCircle(); });
        },

        setSetting: (k, v) => {
          const prev = get().settings;
          set({ settings: { ...prev, [k]: v } });
          const col = { contribute: 'contribute_worldwide', notify: 'notify_circle', remind: 'remind_billing', circle: 'share_circle' }[k];
          void write(() => supabase.from('profiles').update({ [col]: v }).eq('id', get().userId!), { settings: prev });
        },

        setName: (name) => {
          const prev = get().name;
          set({ name });
          void write(() => supabase.from('profiles').update({ display_name: name }).eq('id', get().userId!), { name: prev });
        },

        showError: (msg) => set({ error: { msg, id: Date.now() } }),
        showNotice: (msg) => set({ error: { msg, id: Date.now(), info: true } }),
        hideToast: () => set({ toast: null }),
        hideError: () => set({ error: null }),
      };
    },
    {
      // Cached copy so the app opens instantly; refreshed from the server on launch.
      name: 'circle-ratings-cache-v4',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (s): UserData => {
        // Keep only catalogue titles this user has rated or saved; search results are fetched again when needed.
        const keep = (k: string) => !k.includes(':') || k in s.my || k in s.want;
        const custom = Object.fromEntries(Object.entries(s.custom).filter(([k]) => keep(k)));
        const titleIds = Object.fromEntries(Object.entries(s.titleIds).filter(([k]) => keep(k)));
        return {
          userId: s.userId, name: s.name, want: s.want, my: s.my, rAt: s.rAt, fresh: s.fresh, custom,
          vis: s.vis, grants: s.grants, settings: s.settings, circle: s.circle, titleIds, access: s.access,
        };
      },
    },
  ),
);

type OverviewRow = { member_id: string; name: string; real_name?: string | null; sees_mine: boolean; i_see_theirs: boolean; rated: number | null; top_title_key: string | null };
function toMembers(rows: OverviewRow[] | null): Member[] {
  return (rows ?? []).map((r) => ({
    id: r.member_id, name: r.name, realName: r.real_name ?? r.name, seesMine: r.sees_mine, iSee: r.i_see_theirs,
    rated: r.rated == null ? null : Number(r.rated), topKey: r.top_title_key,
  }));
}

// ---- Derived values -------------------------------------------------------

/** Names of circle members who can see my list and get rating notifications. */
export function viewers(s: Pick<UserData, 'vis' | 'grants' | 'circle'>) {
  return s.circle.filter((m) => s.vis === 'all' || (s.vis === 'some' && s.grants[m.id])).map((m) => m.name);
}

export const wantKeys = (s: Pick<UserData, 'want'>) => Object.keys(s.want).filter((k) => s.want[k]);

/** Fetch details for titles that came from somewhere else (other people, server lists) and aren't known yet. */
export function useTitles(keys: (string | null | undefined)[]) {
  const ensure = useApp((s) => s.ensureTitles);
  const sig = keys.filter(Boolean).join('|');
  useEffect(() => {
    if (sig) void ensure(sig.split('|'));
  }, [sig, ensure]);
}

export function useMe() {
  const name = useApp((s) => s.name) || 'You';
  return { name, first: name.split(' ')[0], initial: name[0]?.toUpperCase() ?? '?' };
}
