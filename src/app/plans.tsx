// Paywall. Shown to signed-in people without access. The headline, steps and small print follow whatever
// introductory offer the store gives this person: a free trial, a discounted first month (e.g. 99p), or both.
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Linking, Platform, Pressable, View } from 'react-native';
import { Logo } from '../components/Logo';
import { PeriodSwitch, PlanCards } from '../components/PlanPicker';
import { Btn, Card, Disc, H, Page, Row, T } from '../components/ui';
import { fmtDay } from '../data/model';
import {
  available, buy, introPhrase, loadPlans, nicePrice, PRIVACY_URL, restore, storeName, syncWithServer, TERMS_URL, type Period, type Plan, type Tier,
} from '../lib/billing';
import { signOut } from '../lib/supabase';
import { useApp } from '../state/store';
import { c, color } from '../theme';

const addDays = (n: number) => new Date(Date.now() + n * 86400000);
// Boxing Day sale: the banner only shows while the store is really giving this person a discounted price.
const SALE_ENDS = Date.parse('2027-01-01T00:00:00Z'); // midnight UK, 31 Dec

export default function Plans() {
  const s = useApp();
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [period, setPeriod] = useState<Period>('month');
  const [tier, setTier] = useState<Tier>('individual');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saleOn] = useState(() => Date.now() < SALE_ENDS);

  const [loadError, setLoadError] = useState('');
  const load = () =>
    loadPlans()
      .then((p) => (p.length ? setPlans(p) : setLoadError('The store didn’t return any plans.')))
      .catch((e: Error) => setLoadError(e?.message || 'Couldn’t reach the store.'));
  const retry = () => {
    setLoadError('');
    void load();
  };
  useEffect(() => {
    void load();
  }, []);

  const plan = plans?.find((p) => p.tier === tier && p.period === period);
  const offer = plan?.offer ?? null;
  const freeDays = offer?.freeDays ?? 0;
  const trial = freeDays > 0;
  const intro = offer ? introPhrase(offer, period) : ''; // e.g. "99p for your first month"
  const per = period === 'year' ? 'year' : 'month';
  const headline = trial && intro
    ? `Free for ${freeDays} days, then ${intro}`
    : trial
      ? `Try everything free for ${freeDays} days`
      : intro
        ? intro.replace(/^(.+?) for your first (.+)$/, (_, price: string, what: string) => `Your first ${what} for ${price}`)
        : 'Choose your plan';
  const firstCharge = offer?.introPrice ? nicePrice(offer.introPrice) : '';

  const start = async () => {
    if (!plan || busy) return;
    setBusy(true);
    setError('');
    const r = await buy(plan, null);
    if (r.ok) {
      // The server confirms the purchase (sync + webhook). Keep asking for up to ~30 seconds so access
      // appears without a restart; ask the server to re-check with the store every few tries.
      for (let i = 0; i < 15 && !useApp.getState().access?.has_access; i++) {
        if (i > 0 && i % 3 === 0) await syncWithServer();
        await s.refreshAccess();
        if (!useApp.getState().access?.has_access) await new Promise((res) => setTimeout(res, 2000));
      }
      setBusy(false);
      if (!useApp.getState().access?.has_access) setError('Purchase received. It’s taking longer than usual to activate. Tap Restore purchases below, or close and reopen the app.');
      return;
    }
    setBusy(false);
    if (!r.cancelled) setError(r.message);
  };

  const doRestore = async () => {
    setBusy(true);
    const r = await restore();
    await s.refreshAccess();
    setBusy(false);
    if (!r.ok) setError(r.message);
    else if (!useApp.getState().access?.has_access) setError('No active subscription found for this account.');
  };

  return (
    <Page>
      <Logo mark={56} text={26} />
      {!!offer?.introPrice && saleOn && (
        <Card bg={color.a400} style={{ padding: 12, alignItems: 'center' }}>
          <T size={15} weight="bold" color={c.ink} center>Boxing Day sale · ends 31 December</T>
          <T size={12} color={c.ink} center>New members save up to 63% for their whole first year</T>
        </Card>
      )}
      <View>
        <H size={32}>{headline}</H>
        <T size={13} color={c.textMuted}>{trial || intro ? 'Step 2 of 2' : 'Your ratings and lists are kept safe'}</T>
      </View>

      {trial && (
        // Compact three-step timeline, side by side, so the start button fits on screen.
        <Row gap={8} style={{ alignItems: 'flex-start' }}>
          {[
            { n: '1', bg: color.a400, title: 'Today', sub: 'Full access' },
            { n: String(Math.max(1, freeDays - 2)), bg: color.s400, title: `Day ${Math.max(1, freeDays - 2)} · ${fmtDay(addDays(Math.max(1, freeDays - 2)))}`, sub: 'We’ll remind you' },
            { n: String(freeDays), bg: color.n400, title: `Day ${freeDays} · ${fmtDay(addDays(freeDays))}`, sub: intro ? `${firstCharge} first ${per}` : 'Plan starts' },
          ].map((x) => (
            <View key={x.n} style={{ flex: 1, alignItems: 'center', gap: 4 }}>
              <Disc size={26} bg={x.bg} fg={c.ink} label={x.n} display={false} />
              <T size={12} weight="bold" center>{x.title}</T>
              <T size={11} color={c.textSoft} center>{x.sub}</T>
            </View>
          ))}
        </Row>
      )}

      {!trial && !!intro && !!plan && (
        <Card bg={color.a800} style={{ padding: 14 }}>
          <T size={14} weight="bold" color={color.a100}>{firstCharge} today, full access straight away.</T>
          <T size={13} color={color.a200}>Then {plan.priceString} a {per}. Cancel any time.</T>
        </Card>
      )}

      <PeriodSwitch value={period} onChange={setPeriod} />
      {plans ? (
        <PlanCards plans={plans} period={period} value={tier} onChange={setTier} />
      ) : loadError ? (
        <Card style={{ padding: 14, gap: 8 }}>
          <T size={13} color={c.textSoft}>Couldn’t load the plans. Check your connection and try again.</T>
          <T size={11} color={c.textMuted}>{loadError}</T>
          <Btn small kind="secondary" label="Try again" onPress={retry} />
        </Card>
      ) : (
        <T size={13} color={c.textMuted} center>Loading plans…</T>
      )}

      {!available() && (
        <Card style={{ padding: 14 }}>
          <T size={13} color={c.textSoft}>Subscriptions are bought in the iPhone or Android app, through {Platform.OS === 'android' ? 'Google Play' : 'the App Store or Google Play'}. Prices shown here are a preview.</T>
        </Card>
      )}
      {!!error && <Card bg={color.a800} style={{ padding: 14 }}><T size={13} color={color.a100}>{error}</T></Card>}

      {/* No button until a real plan has loaded: otherwise it reads "Subscribe for  a month". */}
      {!!plan && (
        <Btn
          label={busy ? 'Please wait…' : trial ? 'Start my free trial' : intro ? `Start for ${firstCharge}` : `Subscribe for ${plan.priceString} a ${per}`}
          disabled={busy || !available()}
          onPress={start}
        />
      )}
      {/* Required disclosure: price, renewal, how to cancel. */}
      <T size={12} color={c.textMuted} center>
        {plan
          ? trial
            ? `No charge today. Cancel before ${fmtDay(addDays(freeDays))} and you won’t pay. After that it’s ${intro ? `${intro}, then ` : ''}${plan.priceString} a ${per}, renewing automatically until you cancel in ${storeName()} settings.`
            : intro
              ? `You’ll pay ${intro.replace(' for your first', ' today for your first')}. After that it’s ${plan.priceString} a ${per}, renewing automatically until you cancel in ${storeName()} settings.`
              : `${plan.priceString} a ${per}, renewing automatically until you cancel. Cancel anytime in ${storeName()} settings.`
          : ''}
      </T>

      <Row gap={18} style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
        <Pressable onPress={() => router.push('/family-join')}><T size={13} weight="bold" color={color.a300}>Have a family invitation?</T></Pressable>
        <Pressable onPress={doRestore} disabled={busy}><T size={13} weight="bold" color={c.textSoft}>Restore purchases</T></Pressable>
      </Row>
      <Row gap={18} style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
        {!!TERMS_URL && <Pressable onPress={() => Linking.openURL(TERMS_URL)}><T size={12} color={c.textMuted}>Terms of use</T></Pressable>}
        {!!PRIVACY_URL && <Pressable onPress={() => Linking.openURL(PRIVACY_URL)}><T size={12} color={c.textMuted}>Privacy policy</T></Pressable>}
        <Pressable onPress={() => router.push('/profile')}><T size={12} color={c.textMuted}>Account</T></Pressable>
        <Pressable onPress={() => signOut()}><T size={12} color={c.textMuted}>Sign out</T></Pressable>
      </Row>
    </Page>
  );
}
