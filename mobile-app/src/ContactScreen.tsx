// One contact: write to them, rename them, take back what they have not received, remove
// them. Their messages are not here: everything said is in the one thread.
import { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { nameOf, type Contact, type ContactRemoval } from 'tc-client';
import { Button } from './Button';
import { confirm } from './platform/confirm';
import { styles } from './styles';

export function ContactScreen(props: {
  contact: Contact;
  online: boolean;
  /** Choose them as who the next message goes to, and go to the thread. */
  onWrite(): void;
  /** Take back the messages they have not received yet (D17) — never that you read theirs (D26). */
  onTakeBack(): void;
  /** `undefined` goes back to the label. Resolves an explanation if the alias is refused. */
  onAlias(alias: string | undefined): Promise<string | undefined>;
  onRemove(): void;
  /** The groups removing them would end for this phone, before it is done (D28). */
  onPreviewRemoval(): Promise<ContactRemoval>;
}) {
  const [alias, setAlias] = useState(props.contact.alias ?? '');
  const [aliasProblem, setAliasProblem] = useState<string>();
  const [tookBack, setTookBack] = useState(false);

  async function saveAlias(next: string | undefined) {
    setAliasProblem(await props.onAlias(next));
  }

  async function confirmRemove() {
    // The groups you share: leaving them is part of it (D28), so say so before, not after.
    const groups = await props.onPreviewRemoval().catch((): ContactRemoval => ({ left: [], removed: [] }));
    const groupsNote =
      (groups.left.length > 0
        ? ` You will also leave ${groups.left.map((g) => g.name).join(', ')}: you removed someone in ${groups.left.length > 1 ? 'them' : 'it'}, and did not make ${groups.left.length > 1 ? 'them' : 'it'}.`
        : '') +
      (groups.removed.length > 0
        ? ` In ${groups.removed.map((g) => g.name).join(', ')}, which you made, you stay and they are taken out.`
        : '') +
      (groups.left.length + groups.removed.length > 0 ? ' The others in those groups are told.' : '');
    const sure = await confirm(
      `Remove ${nameOf(props.contact)}?`,
      'You will no longer be contacts, on either side, and messages and files waiting between you are deleted. ' +
        `To write to each other again you must meet again.${groupsNote}`,
      'Remove',
    );
    if (sure) props.onRemove();
  }

  return (
    <View style={styles.flex}>
      <View style={styles.wrap}>
        <Button title="Write to them" onPress={props.onWrite} testID="write" />
      </View>

      <Text style={styles.label}>Your name for them, on this phone only</Text>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, styles.flex]}
          value={alias}
          onChangeText={setAlias}
          placeholder={props.contact.label}
          testID="alias"
        />
        <Button title="Save" disabled={alias.trim() === ''} onPress={() => void saveAlias(alias)} testID="save-alias" />
        {props.contact.alias !== undefined && (
          <Button
            title={`Back to ${props.contact.label}`}
            kind="quiet"
            onPress={() => {
              setAlias('');
              void saveAlias(undefined);
            }}
            testID="clear-alias"
          />
        )}
      </View>
      {aliasProblem && <Text style={styles.problem}>{aliasProblem}</Text>}

      <Text style={styles.label}>What you sent them</Text>
      <View style={styles.wrap}>
        <Button
          title="Take back"
          kind="quiet"
          disabled={!props.online}
          onPress={() => {
            props.onTakeBack();
            setTookBack(true);
          }}
          testID="take-back"
        />
      </View>
      <Text style={styles.help}>
        {tookBack
          ? 'Deleted the messages they had not received yet. That you read theirs, they still learn.'
          : 'Deletes from the server the messages they have not received yet. You are not told what they were.'}
      </Text>

      <Text style={styles.label}>No longer contacts</Text>
      <View style={styles.wrap}>
        <Button title="Remove" kind="danger" disabled={!props.online} onPress={() => void confirmRemove()} testID="remove" />
      </View>
    </View>
  );
}
