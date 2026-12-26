// Store purchases via RevenueCat. Only runs in the iOS/Android app (a development or store build).
// In the browser or Expo Go there is no store, so `available()` is false and the paywall says so.
// Access itself is always decided by the server (my_access); this module only buys, restores and syncs.
import { Linking, Platform } from 'react-native';
import Purchases, {
  INTRO_ELIGIBILITY_STATUS,
  PURCHASES_ERROR_CODE,
  type PurchasesPackage,
} from 'react-native-purchases';
import { supabase } from './supabase';

export type Tier = 'individual' | 'family' | 'extended';
export type Period = 'month' | 'year';

export const TIERS: { tier: Tier; name: string; places: number; codes: number }[] = [
  { tier: 'individual', name: 'Individual', places: 1, codes: 0 },
  { tier: 'family', name: 'Family', places: 6, codes: 5 },
  { tier: 'extended', name: 'Extended family', places: 10, codes: 9 },
];

/** Design prices: shown only where the store can't supply real ones (browser preview). */
export const FALLBACK_PRICES: Record<Tier, Record<Period, number>> = {
  individual: { month: 3.99, year: 39.99 },
  family: { month: 6.99, year: 79.99 },
  extended: { month: 9.99, year: 99.99 },
};

export type Plan = {
  tier: Tier;
  period: Period;
  price: number;
  priceString: string;
  trialEligible: boolean; // this person gets a free period first
  offer: Offer | null; // what the store will give this person before the full price, if anything
  pkg: PurchasesPackage | null; // null = preview only, can't buy
  productId: string | null;
};

/**
 * A store introductory offer, read from the store rather than assumed: a free period, a discounted
 * price for the first few billing periods (e.g. "first month for 99p"), or Play's free-then-discounted.
 */
export type Offer = {
  freeDays: number; // 0 = no free period
  introPrice: string | null; // e.g. "£0.99" per billing period, null = no discounted price
  introPeriods: number; // how many billing periods at introPrice
  introDays: number; // total length of the discounted stretch in days
};

type Dur = { unit: string; value: number };
const days = ({ unit, value }: Dur) =>
  value * ({ DAY: 1, WEEK: 7, MONTH: 30, YEAR: 365 } as Record<string, number>)[unit.toUpperCase()] || 0;

function offerOf(p: PurchasesPackage, eligible: boolean): Offer | null {
  if (!eligible) return null;
  const opt = p.product.defaultOption; // Play: the best offer Google says this person may have
  if (opt) {
    const free = opt.freePhase;
    const intro = opt.introPhase;
    const introCycles = intro?.billingCycleCount ?? 1;
    const o: Offer = {
      freeDays: free ? days(free.billingPeriod) * (free.billingCycleCount ?? 1) : 0,
      introPrice: intro ? intro.price.formatted : null,
      introPeriods: intro ? introCycles : 0,
      introDays: intro ? days(intro.billingPeriod) * introCycles : 0,
    };
    return o.freeDays || o.introPrice ? o : null;
  }
  const ip = p.product.introPrice; // App Store: one introductory offer per plan
  if (!ip) return null;
  const len = days({ unit: ip.periodUnit, value: ip.periodNumberOfUnits });
  if (ip.price === 0) return { freeDays: len * ip.cycles, introPrice: null, introPeriods: 0, introDays: 0 };
  return { freeDays: 0, introPrice: ip.priceString, introPeriods: ip.cycles, introDays: len * ip.cycles };
}

const KEY = Platform.select({
  ios: process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY,
  android: process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY,
});

let configured = false; // Purchases.configure may only ever be called once per app run
let currentUser: string | null = null; // the RevenueCat app user id we are logged in as (null = anonymous)

export const available = () => (Platform.OS === 'ios' || Platform.OS === 'android') && !!KEY;

/**
 * Tie RevenueCat to the Supabase user id, so the server can look purchases up by that id.
 * Configure once; after that, switching accounts (including after a sign-out) must use logIn, or purchases
 * land on an anonymous id the server can't find.
 */
export async function identify(userId: string | null) {
  if (!available()) return;
  try {
    if (!configured) {
      if (!userId) return;
      Purchases.configure({ apiKey: KEY!, appUserID: userId });
      configured = true;
      currentUser = userId;
    } else if (userId && userId !== currentUser) {
      await Purchases.logIn(userId);
      currentUser = userId;
    } else if (!userId && currentUser) {
      // Signed out: forget the last user. RevenueCat makes an anonymous id until the next sign-in.
      await Purchases.logOut().catch(() => {});
      currentUser = null;
    }
  } catch {
    // Billing problems must never block the rest of the app.
  }
}

/** Make sure RevenueCat is on the signed-in user before anything is bought or restored. */
async function ensureIdentified() {
  const { data } = await supabase.auth.getSession();
  const uid = data.session?.user.id ?? null;
  if (uid && uid !== currentUser) await identify(uid);
}

const tierOf = (id: string) => (id.toLowerCase().match(/(?:^|_)(individual|family|extended)(?:[_:.]|$)/)?.[1] as Tier | undefined) ?? null;
const periodOf = (id: string) => (/annual|year/i.test(id) ? 'year' : 'month') as Period;

export async function loadPlans(): Promise<Plan[]> {
  if (!available()) {
    return TIERS.flatMap(({ tier }) =>
      (['month', 'year'] as Period[]).map((period) => ({
        tier, period, price: FALLBACK_PRICES[tier][period], priceString: `£${FALLBACK_PRICES[tier][period].toFixed(2)}`,
        trialEligible: true, offer: { freeDays: 7, introPrice: null, introPeriods: 0, introDays: 0 }, pkg: null, productId: null,
      })),
    );
  }
  // Never leave the screen on "Loading plans…" for ever: give the store 20 seconds, then show an error with a retry.
  await ensureIdentified();
  const offerings = await Promise.race([
    Purchases.getOfferings(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The store took too long to answer.')), 20000)),
  ]);
  const pkgs = offerings.current?.availablePackages ?? [];
  let eligibility: Record<string, { status: INTRO_ELIGIBILITY_STATUS }> = {};
  if (Platform.OS === 'ios' && pkgs.length) {
    eligibility = await Purchases.checkTrialOrIntroductoryPriceEligibility(pkgs.map((p) => p.product.identifier)).catch(() => ({}));
  }
  const plans: Plan[] = [];
  for (const p of pkgs) {
    const id = p.product.identifier;
    const tier = tierOf(id);
    if (!tier) continue;
    // iOS asks Apple who may have the introductory offer; Play only lists offers the person is eligible for.
    const eligible = Platform.OS === 'ios'
      ? eligibility[id]?.status === INTRO_ELIGIBILITY_STATUS.INTRO_ELIGIBILITY_STATUS_ELIGIBLE
      : true;
    const offer = offerOf(p, eligible);
    plans.push({
      tier, period: periodOf(id), price: p.product.price, priceString: p.product.priceString,
      trialEligible: !!offer?.freeDays, offer, pkg: p, productId: id,
    });
  }
  return plans;
}

/** Ask the server to pull this user's latest state from RevenueCat (doesn't wait for the webhook). */
export async function syncWithServer() {
  await supabase.functions.invoke('sync-subscription', { method: 'POST' }).catch(() => {});
}

export type BuyResult = { ok: true } | { ok: false; cancelled: boolean; message: string };

export async function buy(plan: Plan, currentProductId?: string | null): Promise<BuyResult> {
  if (!plan.pkg) return { ok: false, cancelled: false, message: 'Subscriptions are bought in the iPhone or Android app.' };
  try {
    // Android needs to be told which subscription is being replaced; iOS handles this within the subscription group.
    await ensureIdentified();
    const change = Platform.OS === 'android' && currentProductId && currentProductId !== plan.productId
      ? { oldProductIdentifier: currentProductId.split(':')[0] }
      : null;
    await Purchases.purchasePackage(plan.pkg, null, change);
    await syncWithServer();
    return { ok: true };
  } catch (e) {
    const err = e as { code?: string; userCancelled?: boolean | null; message?: string };
    const cancelled = err.code === PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR || !!err.userCancelled;
    return { ok: false, cancelled, message: cancelled ? '' : err.message ?? 'The purchase didn’t go through.' };
  }
}

export async function restore(): Promise<BuyResult> {
  if (!available()) return { ok: false, cancelled: false, message: 'Restore works in the iPhone or Android app.' };
  try {
    await ensureIdentified();
    await Purchases.restorePurchases();
    await syncWithServer();
    return { ok: true };
  } catch (e) {
    return { ok: false, cancelled: false, message: (e as Error).message ?? 'Couldn’t restore purchases.' };
  }
}

/**
 * Store-owned cancel/manage screen. Cancelling always happens in the store, never in our app.
 * Android goes straight to Google Play's subscriptions page (RevenueCat's manage sheet is iPhone-only).
 * Returns false if nothing could be opened, so the screen can tell the person how to get there themselves.
 */
export async function manage(store?: string | null, productId?: string | null): Promise<boolean> {
  const android = store === 'play_store' || (!store && Platform.OS === 'android');
  if (!android && Platform.OS === 'ios' && available()) {
    try {
      await Purchases.showManageSubscriptions();
      return true;
    } catch {
      // fall through to the store's web page
    }
  }
  const sku = productId?.split(':')[0];
  const url = android
    ? `https://play.google.com/store/account/subscriptions?package=com.davala.circleratings${sku ? `&sku=${encodeURIComponent(sku)}` : ''}`
    : 'https://apps.apple.com/account/subscriptions';
  try {
    await Linking.openURL(url);
    return true;
  } catch {
    return false;
  }
}

export const storeName = (store?: string | null) =>
  store === 'play_store' ? 'Google Play' : store === 'app_store' ? 'the App Store' : Platform.OS === 'android' ? 'Google Play' : 'the App Store';

/** Annual saving vs paying monthly for a year, as a whole percent. */
export function annualSaving(plans: Plan[], tier: Tier) {
  const m = plans.find((p) => p.tier === tier && p.period === 'month');
  const y = plans.find((p) => p.tier === tier && p.period === 'year');
  if (!m || !y || !m.price) return 0;
  return Math.max(0, Math.round((1 - y.price / (m.price * 12)) * 100));
}

export const TERMS_URL = process.env.EXPO_PUBLIC_TERMS_URL || '';
export const PRIVACY_URL = process.env.EXPO_PUBLIC_PRIVACY_URL || '';

/** "£0.99" → "99p"; anything else as the store wrote it. */
export const nicePrice = (s: string) => {
  const m = s.match(/^£0\.(\d\d)$/);
  return m ? `${Number(m[1])}p` : s;
};

/** "99p for your first month", "99p a month for your first 3 months", "£9.99 for your first year". */
export function introPhrase(o: Offer, period: Period) {
  if (!o.introPrice) return '';
  const price = nicePrice(o.introPrice);
  const unit = period === 'year' ? 'year' : 'month';
  if (unit === 'month' && o.introPeriods === 12) return `${price} a month for your first year`;
  return o.introPeriods > 1
    ? `${price} a ${unit} for your first ${o.introPeriods} ${unit}s`
    : `${price} for your first ${unit}`;
}
