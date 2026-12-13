// "Who else should be in your club?" sheet. Appears once, just after the rating toast,
// when someone reaches 3, 10 or 25 ratings and their circle is still small.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, Share, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { item } from '../data/model';
import { inviteMessage } from '../lib/invites';
import { supabase } from '../lib/supabase';
import { useApp, useMe } from '../state/store';
import { alpha, c, color, radius } from '../theme';
import { Icon } from './Icon';
import { Btn, H, Row, T } from './ui';

const MILESTONES = [3, 10, 25];
const ENOUGH_MEMBERS = 3; // stop asking once the circle has this many people
const SHOWN_KEY = 'invite-prompt-shown';
const AFTER_TOAST_MS = 4800;
const EASE = Easing.bezier(0.2, 0.9, 0.25, 1);

async function shownMilestones(uid: string): Promise<number[]> {
  try {
    const raw = await AsyncStorage.getItem(`${SHOWN_KEY}:${uid}`);
    return raw ? (JSON.parse(raw) as number[]) : [];
  } catch {
    return [];
  }
}
async function markShown(uid: string, m: number) {
  const list = await shownMilestones(uid);
  if (!list.includes(m)) await AsyncStorage.setItem(`${SHOWN_KEY}:${uid}`, JSON.stringify([...list, m])).catch(() => {});
}

export function InvitePrompt() {
  const toast = useApp((s) => s.toast);
  const userId = useApp((s) => s.userId);
  const circle = useApp((s) => s.circle);
  const custom = useApp((s) => s.custom);
  const me = useMe();
  const insets = useSafeAreaInsets();
  const [anim] = useState(() => new Animated.Value(0));
  const [rated, setRated] = useState<{ key: string; val: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const lastToast = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Decide after each saved rating whether this is a milestone worth asking at.
  useEffect(() => {
    if (!toast || !userId || toast.id === lastToast.current) return;
    lastToast.current = toast.id;
    const s = useApp.getState();
    const count = Object.keys(s.my).filter((k) => s.my[k]).length;
    if (!MILESTONES.includes(count) || s.circle.length >= ENOUGH_MEMBERS) return;
    // Not cancelled when the toast clears itself: the prompt is meant to follow it.
    void shownMilestones(userId).then((shown) => {
      if (shown.includes(count)) return;
      void markShown(userId, count);
      const at = { key: toast.key, val: toast.val };
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        const now = useApp.getState();
        if (now.sheet.open || now.userId !== userId) return;
        setRated(at);
      }, AFTER_TOAST_MS);
    });
  }, [toast, userId]);

  useEffect(() => {
    if (rated) Animated.timing(anim, { toValue: 1, duration: 450, easing: EASE, useNativeDriver: true }).start();
  }, [rated, anim]);

  const close = () =>
    Animated.timing(anim, { toValue: 0, duration: 300, easing: EASE, useNativeDriver: true }).start(() => setRated(null));

  const invite = async () => {
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc('my_invite_code', { p_new: false });
      if (error || !data) throw error ?? new Error('no code');
      await Share.share({ message: inviteMessage(me.first, data as string) });
      close();
    } catch {
      // No share sheet or no code: the Invite screen has copy and retry.
      close();
      router.push('/invite');
    } finally {
      setBusy(false);
    }
  };

  if (!rated) return null;
  const title = item(rated.key, custom).title;
  const lead = rated.val >= 4
    ? `You gave ${title} ${rated.val} ♥. Who else would love it?`
    : circle.length
      ? `Your club has ${circle.length + 1} members so far. Who’s missing?`
      : 'SofaClub is better with your people.';

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: alpha(c.ink, 0.6), opacity: anim }]}>
        <Pressable accessibilityLabel="Close" style={{ flex: 1 }} onPress={close} />
      </Animated.View>
      <Animated.View
        style={[
          styles.sheet,
          { paddingBottom: insets.bottom + 20, transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [500, 0] }) }] },
        ]}
      >
        <View style={styles.grip} />
        <Row>
          <View style={styles.icon}><Icon name="userPlus" size={22} color={c.text} /></View>
          <View style={{ flex: 1 }}>
            <T size={11} weight="bold" color={color.s300} style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>Members only</T>
            <H size={22}>Who else should be in your club?</H>
          </View>
        </Row>
        <T size={14} color={c.textSoft}>
          {lead} Invite family and friends and you’ll see each other’s ratings and watchlists. Only the people you invite, nobody else.
        </T>
        <Btn label={busy ? 'Getting your invite…' : 'Invite someone'} icon="userPlus" disabled={busy} onPress={invite} />
        <Btn label="Not now" kind="secondary" onPress={close} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: color.n800,
    borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, paddingHorizontal: 20, paddingTop: 10, gap: 16,
  },
  grip: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: color.n600 },
  icon: { width: 48, height: 48, borderRadius: 24, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
});
