import { useLocalSearchParams } from 'expo-router';
import { TheirCircle } from '../../components/TheirCircle';
import { BackHeader, Page, T } from '../../components/ui';
import { useApp } from '../../state/store';
import { c } from '../../theme';

/** Who else is in a friend's circle, opened from the button at the top of their page. */
export default function FriendCircle() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const m = useApp((s) => s.circle.find((x) => x.id === id));
  const first = m?.name.split(' ')[0] ?? 'Their';
  return (
    <Page>
      <BackHeader title={m ? `${first}’s circle` : 'Circle'} />
      {m && id ? <TheirCircle friendId={id} first={first} /> : <T size={15} color={c.textMuted} center>This person isn’t in your circle any more.</T>}
    </Page>
  );
}
