import { router } from 'expo-router';
import { useState } from 'react';
import { Share, View } from 'react-native';
import { inviteMessage } from '../lib/invites';
import { supabase } from '../lib/supabase';
import { useMe } from '../state/store';
import { color } from '../theme';
import { Btn, Card, Row, T } from './ui';
import { Icon } from './Icon';

/** Invite someone to SofaClub: one message with the iPhone and Android download links and your circle invite. */
export function InviteCard() {
  const me = useMe();
  const [busy, setBusy] = useState(false);

  const send = async () => {
    setBusy(true);
    const { data, error } = await supabase.rpc('my_invite_code', { p_new: false });
    setBusy(false);
    if (error || !data) return router.push('/invite');
    try {
      await Share.share({ message: inviteMessage(me.first, data as string) });
    } catch {
      router.push('/invite'); // no share sheet here (some browsers): the invite screen can copy it
    }
  };

  return (
    <Card bg={color.s700} style={{ gap: 12 }}>
      <Row>
        <Icon name="userPlus" size={22} color={color.s200} />
        <View style={{ flex: 1 }}>
          <T size={15} weight="bold">Invite friends and family</T>
          <T size={12} color={color.s100}>Send a link for iPhone or Android. They join your circle when they sign up.</T>
        </View>
      </Row>
      <Row gap={8}>
        <Btn small label="Send invite" onPress={() => void send()} disabled={busy} style={{ flex: 1 }} />
        <Btn small label="Invite code" kind="secondary" onPress={() => router.push('/invite')} style={{ flex: 1, backgroundColor: color.s900 }} />
      </Row>
    </Card>
  );
}
