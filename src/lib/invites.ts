import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';

const KEY = 'pending-invite-code';
export const CODE_RE = /^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$/;

/** Normalise "abcd efgh" / "ABCDEFGH" to "ABCD-EFGH". Returns null if it can't be a code. */
export function normaliseCode(raw: string) {
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length !== 8 || !CODE_RE.test(c)) return null;
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

/** Family plan invitation: "heart abcd efgh" / "HEARTABCDEFGH" → "HEART-ABCD-EFGH", or null. */
export function normaliseFamilyCode(raw: string) {
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^HEART/, '');
  if (c.length !== 8 || !/^[A-HJ-NP-Z2-9]{8}$/.test(c)) return null;
  return `HEART-${c.slice(0, 4)}-${c.slice(4)}`;
}

// Invite links are ordinary https links so WhatsApp, Messages and email make them tappable.
// The web page opens the app (sofaclub://…) or offers the download if it isn't installed.
const WEB = 'https://sofaclub.online';
const scheme = String(Constants.expoConfig?.scheme ?? 'sofaclub');
const schemeParam = scheme === 'sofaclub' ? '' : `&s=${scheme}`;

export const APP_STORE = 'https://apps.apple.com/gb/app/id6837823830';
export const PLAY_STORE = 'https://play.google.com/store/apps/details?id=com.davala.circleratings';

export const familyInviteLink = (code: string) => `${WEB}/f/?c=${encodeURIComponent(code)}${schemeParam}`;

export function familyInviteMessage(name: string, code: string, planName: string) {
  return `${name} has added you to their SofaClub ${planName}. No payment needed.\n\nGet the app:\niPhone: ${APP_STORE}\nAndroid: ${PLAY_STORE}\n\nThen tap to join: ${familyInviteLink(code)}\nOr in the app, tap “Have a family invitation?” and enter ${code}`;
}

/** Tappable link to join someone's circle. */
export const inviteLink = (code: string) => `${WEB}/i/?c=${encodeURIComponent(code)}${schemeParam}`;

export function inviteMessage(name: string, code: string) {
  return `${name} invited you to join their circle on SofaClub, where we rate films, TV, books and albums in hearts.\n\nGet the app:\niPhone: ${APP_STORE}\nAndroid: ${PLAY_STORE}\n\nThen tap to join my circle: ${inviteLink(code)}\nOr enter the code ${code} under Invite → “Have a code?”`;
}

// Remember a code opened while signed out, so we can offer it right after sign-in.
export const savePendingInvite = (code: string) => AsyncStorage.setItem(KEY, code).catch(() => {});
export async function takePendingInvite() {
  try {
    const c = await AsyncStorage.getItem(KEY);
    if (c) await AsyncStorage.removeItem(KEY);
    return c;
  } catch {
    return null;
  }
}
