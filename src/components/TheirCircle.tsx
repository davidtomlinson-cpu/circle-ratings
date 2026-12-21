import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { friendlyError, supabase } from '../lib/supabase';
import { useApp } from '../state/store';
import { c, color } from '../theme';
import { Btn, Card, Disc, ListRow, T } from './ui';

type Status = 'in_circle' | 'sent' | 'asked_you' | 'can_invite';
type Person = { id: string; name: string; status: Status };

/** Who else is in a friend's circle, with a button to ask each of them into yours. */
export function TheirCircle({ friendId, first }: { friendId: string; first: string }) {
  const s = useApp();
  const [shared, setShared] = useState<boolean | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void supabase.rpc('friend_circle', { p_friend: friendId }).then(({ data, error }) => {
      if (error || !live) return; // e.g. they've just left your circle: the screen already says so
      const d = data as { shared: boolean; people?: Person[] };
      setShared(d.shared);
      setPeople(d.people ?? []);
    });
    return () => { live = false; };
  }, [friendId]);

  const setStatus = (id: string, status: Status) => setPeople((p) => p.map((x) => (x.id === id ? { ...x, status } : x)));

  const invite = async (p: Person) => {
    setBusy(p.id);
    const { data, error } = await supabase.rpc('send_circle_request', { p_to: p.id });
    setBusy(null);
    if (error) return s.showError(friendlyError(error));
    if (data === 'joined' || data === 'in_circle') {
      setStatus(p.id, 'in_circle');
      void s.refreshCircle();
    } else setStatus(p.id, 'sent');
  };

  const accept = async (p: Person) => {
    setBusy(p.id);
    const { error } = await supabase.rpc('answer_circle_request', { p_from: p.id, p_accept: true });
    setBusy(null);
    if (error) return s.showError(friendlyError(error));
    setStatus(p.id, 'in_circle');
    void s.refreshCircle();
    void s.refreshUnread();
  };

  if (shared === null) return null;

  // Use the name I gave someone already in my circle.
  const nameOf = (p: Person) => s.circle.find((m) => m.id === p.id)?.name ?? p.name;

  return (
    <View style={{ gap: 8 }}>
      <T size={16} weight="bold">In {first}’s circle</T>
      {!shared ? (
        <Card><T size={13} color={c.textMuted}>{first} keeps their circle to themselves.</T></Card>
      ) : !people.length ? (
        <Card><T size={13} color={c.textMuted}>No one else is in {first}’s circle yet.</T></Card>
      ) : (
        <>
          <T size={12} color={c.textMuted}>Know someone? Invite them to your circle. They’ll get a request to accept.</T>
          <View style={{ marginHorizontal: -6 }}>
            {people.map((p) => {
              const name = nameOf(p);
              const right =
                p.status === 'in_circle' ? <T size={12} color={c.textMuted}>In your circle</T>
                : p.status === 'sent' ? <T size={12} color={c.textMuted}>Invite sent</T>
                : p.status === 'asked_you' ? <Btn small kind="positive" label="Accept" disabled={busy === p.id} onPress={() => void accept(p)} />
                : <Btn small label="Invite" disabled={busy === p.id} onPress={() => void invite(p)} />;
              return (
                <ListRow
                  key={p.id}
                  onPress={p.status === 'in_circle' ? () => router.push(`/friend/${p.id}`) : undefined}
                  disc={<Disc bg={color.a300} label={name[0]} display={false} />}
                  title={name}
                  sub={p.status === 'asked_you' ? 'Wants you in their circle' : undefined}
                  right={right}
                />
              );
            })}
          </View>
        </>
      )}
    </View>
  );
}
