// The groups (design/DECISIONS.md D28, D29): invitations to answer, the groups this phone is in, and
// the ones it proposed. A group is a circle — a way to write to several people at once — not a
// conversation: it has no messages of its own, and nothing here is kept of what was said.
import { FlatList, Text, View } from 'react-native';
import type { GroupStatus, GroupView, InvitationView } from 'tc-client';
import { Button } from './Button';
import { styles } from './styles';

/** Where a group this phone proposed stands, in a few words. */
export function proposalText(group: GroupStatus): string {
  const names = (members: Array<{ name: string }>) => members.map((m) => m.name).join(', ');
  switch (group.state) {
    case 'created':
      return 'created: everyone joined';
    case 'cannot_be_created': {
      const why = [
        group.declined.length > 0 ? `${names(group.declined)} declined` : '',
        group.cannotJoin.length > 0 ? `${names(group.cannotJoin)} has not met everyone in it` : '',
        group.unsent.length > 0 ? `could not ask ${names(group.unsent)}` : '',
      ].filter(Boolean);
      return `cannot be created${why.length > 0 ? `: ${why.join('; ')}` : ''}`;
    }
    case 'expired':
      return 'expired: a day passed with no group';
    case 'pending': {
      const waiting = group.invited.filter((m) => !group.joined.some((j) => j.deviceId === m.deviceId));
      return `waiting for ${names(waiting) || 'nobody'}${group.joined.length > 0 ? ` · joined: ${names(group.joined)}` : ''}`;
    }
  }
}

/** What an invitation says, in a few words: who asks, and whether this phone can join. */
function invitationText(invitation: InvitationView): string {
  const from = `from ${invitation.creator.name}`;
  switch (invitation.state) {
    case 'invited':
      return invitation.joinable ? `${from}: you know everyone in it` : `${from}: you cannot join — you have not met ${invitation.strangers} of them`;
    case 'joined':
      return `${from}: you joined; waiting for the others`;
    case 'declined':
      return `${from}: you said no`;
    case 'cannot_join':
      return `${from}: you cannot join — you have not met ${invitation.strangers} of them; ${invitation.creator.name} was told`;
    case 'created':
      return `${from}: you are in it`;
    case 'cancelled':
      return `${from}: it could not be created`;
    case 'expired':
      return `${from}: a day passed with no group`;
  }
}

export function GroupsScreen(props: {
  online: boolean;
  groups: GroupView[];
  invitations: InvitationView[];
  proposals: GroupStatus[];
  onOpen(group: GroupView): void;
  onNew(): void;
  onJoin(invitation: InvitationView): void;
  onDecline(invitation: InvitationView): void;
}) {
  // What was answered and is over is of no use on this screen: invitations to answer, and those waiting.
  const invitations = props.invitations.filter((i) => i.state === 'invited' || i.state === 'joined' || i.state === 'cannot_join');
  return (
    <View style={styles.flex}>
      <View style={styles.row}>
        <Text style={[styles.sectionTitle, styles.flex]}>Groups</Text>
        <Button title="New group" onPress={props.onNew} testID="new-group" />
      </View>
      <FlatList
        style={styles.flex}
        data={[
          ...invitations.map((i) => ({ kind: 'invitation' as const, key: `i-${i.creator.deviceId}-${i.groupId}`, invitation: i })),
          ...props.groups.map((g) => ({ kind: 'group' as const, key: `g-${g.ref}`, group: g })),
          ...props.proposals
            .filter((p) => p.state !== 'created')
            .map((p) => ({ kind: 'proposal' as const, key: `p-${p.groupId}`, proposal: p })),
        ]}
        keyExtractor={(row) => row.key}
        ListEmptyComponent={
          <Text style={styles.empty}>
            No groups. A group is people who have all met each other: start one with “New group”, or wait to be
            invited. Nothing said in it is kept.
          </Text>
        }
        renderItem={({ item: row }) => {
          if (row.kind === 'invitation') {
            const { invitation } = row;
            return (
              <View style={styles.contact} testID={`invitation-${invitation.name}`}>
                <View style={styles.flex}>
                  <Text style={styles.contactName}>{invitation.name}</Text>
                  <Text style={styles.contactLabel}>{invitationText(invitation)}</Text>
                </View>
                {invitation.state === 'invited' && (
                  <View style={styles.row}>
                    <Button
                      title="Join"
                      disabled={!props.online || !invitation.joinable}
                      onPress={() => props.onJoin(invitation)}
                      testID={`join-${invitation.name}`}
                    />
                    <Button
                      title="Decline"
                      kind="quiet"
                      disabled={!props.online}
                      onPress={() => props.onDecline(invitation)}
                      testID={`decline-${invitation.name}`}
                    />
                  </View>
                )}
              </View>
            );
          }
          if (row.kind === 'group') {
            const { group } = row;
            return (
              <Button
                title={`${group.name} — ${group.members.map((m) => m.name).join(', ')}`}
                kind="quiet"
                onPress={() => props.onOpen(group)}
                testID={`group-${group.name}`}
              />
            );
          }
          const { proposal } = row;
          return (
            <View style={styles.contact} testID={`proposal-${proposal.name}`}>
              <View style={styles.flex}>
                <Text style={styles.contactName}>{proposal.name}</Text>
                <Text style={styles.contactLabel}>you asked them: {proposalText(proposal)}</Text>
              </View>
            </View>
          );
        }}
      />
      {!props.online && <Text style={styles.help}>Offline: connect to hear from the others, and to answer.</Text>}
    </View>
  );
}
