// When an over-the-air update fails to download or start, the reason stays on the phone. Send it to our server
// (update_reports) so it can be read there. Only sent when something went wrong, at most once per app launch.
import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { Platform } from 'react-native';
import { supabase } from './supabase';

let sent = false;

export async function reportUpdateProblems(checkError: string | null) {
  if (sent || __DEV__ || !Updates.isEnabled || (Platform.OS !== 'ios' && Platform.OS !== 'android')) return;
  try {
    const { data } = await supabase.auth.getSession();
    if (!data.session) return; // only signed-in people can write reports
    const logs = await Updates.readLogEntriesAsync(2 * 86400000).catch(() => []);
    const bad = logs
      .filter((e) => e.level === 'error' || e.level === 'fatal' || e.level === 'warn')
      .slice(-15)
      .map((e) => ({
        at: new Date(e.timestamp).toISOString(), level: e.level, code: e.code, message: e.message.slice(0, 600),
        update: e.updateId ?? null, stack: e.stacktrace?.slice(0, 6).map((s) => s.slice(0, 200)) ?? null,
      }));
    if (!checkError && !Updates.isEmergencyLaunch && !bad.length) return; // nothing wrong
    sent = true;
    await supabase.from('update_reports').insert({
      platform: Platform.OS,
      app_version: Constants.expoConfig?.version?.slice(0, 40) ?? null,
      runtime: Updates.runtimeVersion?.slice(0, 80) ?? null,
      update_id: Updates.updateId?.slice(0, 80) ?? null,
      embedded: Updates.isEmbeddedLaunch,
      emergency: Updates.isEmergencyLaunch,
      emergency_reason: Updates.emergencyLaunchReason?.slice(0, 2000) ?? null,
      check_error: checkError?.slice(0, 2000) ?? null,
      entries: bad,
    });
  } catch {
    // Reporting must never affect the app.
  }
}
