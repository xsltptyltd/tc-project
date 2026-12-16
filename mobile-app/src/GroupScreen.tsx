// One group this phone is in (design/DECISIONS.md D28, D29): who is in it, as this phone knows them; a
// nickname, on this phone only; writing to it; leaving it; and, for the one who made it, deleting it.
import { useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { GROUP_NICKNAME_MAX_LENGTH, type GroupView } from 'tc-client';
import { Button } from './Button';
import { confirm } from './platform/confirm';
import { styles } from './styles';

export function GroupScreen(props: {
  group: GroupView;
  online: boolean;
  /** Whether this phone made the group: only then can it delete it for everyone. */
  mine: boolean;
  onWrite(): void;
  /** `undefined` goes back to the members' names. Resolves an explanation if the nickname is refused. */
  onNickname(nickname: string | undefined): Promise<string | undefined>;
  onLeave(): void;
  onDelete(): void;
}) {
  const { group } = props;
  const [nickname, setNickname] = useState(group.nickname ?? '');
  const [problem, setProblem] = useState<string>();

  async function save(next: string | undefined) {
    setProblem(await props.onNickname(next));
  }

  async function confirmLeave() {
    const sure = await confirm(
      `Leave ${group.name}?`,
      'The others in it are told, and take you out of their list. You can only be back in it if its creator makes a new group.',
      'Leave',
    );
    if (sure) props.onLeave();
  }

  async function confirmDelete() {
    const sure = await confirm(
      `Delete ${group.name}?`,
      'It is deleted for everyone in it. Messages still on their way to them are delivered all the same.',
      'Delete',
    );
    if (sure) props.onDelete();
  }

  return (
    <ScrollView style={styles.flex} keyboardShouldPersistTaps="handled">
      <View style={styles.wrap}>
        <Button title="Write to the group" onPress={props.onWrite} testID="write-group" />
      </View>

      <Text style={styles.label}>Who your messages reach — as this phone knows them</Text>
      <Text style={styles.contactName} testID="group-members">
        {group.members.map((m) => m.name).join(', ')}
      </Text>
      <Text style={styles.help}>
        Others may have another list: someone may have left, or removed someone, without anyone being told.
      </Text>

      <Text style={styles.label}>Your name for this group, on this phone only</Text>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, styles.flex]}
          value={nickname}
          onChangeText={setNickname}
          placeholder={group.membersName}
          maxLength={GROUP_NICKNAME_MAX_LENGTH}
          testID="group-nickname"
        />
        <Button title="Save" disabled={nickname.trim() === ''} onPress={() => void save(nickname)} testID="save-group-nickname" />
        {group.nickname !== undefined && (
          <Button
            title="Clear"
            kind="quiet"
            onPress={() => {
              setNickname('');
              void save(undefined);
            }}
            testID="clear-group-nickname"
          />
        )}
      </View>
      {problem && (
        <Text style={styles.problem} testID="group-problem">
          {problem}
        </Text>
      )}
      <Text style={styles.help}>Nobody else, and not the server, ever learns it.</Text>

      <Text style={styles.label}>Leave</Text>
      <View style={styles.wrap}>
        <Button title="Leave the group" kind="danger" disabled={!props.online} onPress={() => void confirmLeave()} testID="leave-group" />
        {props.mine && (
          <Button title="Delete it for everyone" kind="danger" disabled={!props.online} onPress={() => void confirmDelete()} testID="delete-group" />
        )}
      </View>
    </ScrollView>
  );
}
