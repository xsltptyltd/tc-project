// Proposing a group (design/DECISIONS.md D28): choose at least two of the people you added. Each of them
// is asked, and checks on their own phone that they have met everyone else in it; it exists when
// everyone has joined. Nobody else is asked, and the server is told nothing of it.
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { GROUP_MAX_MEMBERS, GROUP_MIN_MEMBERS } from 'tc-protocol';
import { byName, nameOf, type Contact } from 'tc-client';
import { Button } from './Button';
import { styles } from './styles';

export function NewGroupScreen(props: { contacts: Contact[]; online: boolean; onCreate(deviceIds: string[]): void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const toggle = (id: string) => setPicked((all) => (all.includes(id) ? all.filter((x) => x !== id) : [...all, id]));
  const enough = picked.length >= GROUP_MIN_MEMBERS - 1;
  return (
    <ScrollView style={styles.flex}>
      <Text style={styles.help}>
        A group is you and at least {GROUP_MIN_MEMBERS - 1} others, up to {GROUP_MAX_MEMBERS} people. Each one
        must have met everyone else in it, or the group cannot be created. It is named by its members.
      </Text>
      <Text style={styles.label}>Ask</Text>
      {props.contacts.length === 0 && <Text style={styles.help}>Nobody yet. Add people under “People”, when you are together.</Text>}
      {byName(props.contacts).map((contact) => (
        <View key={contact.deviceId} style={styles.row}>
          <View style={styles.flex}>
            <Text style={styles.contactName}>{nameOf(contact)}</Text>
          </View>
          <Button
            title={picked.includes(contact.deviceId) ? 'Asking ✓' : 'Ask'}
            kind={picked.includes(contact.deviceId) ? undefined : 'quiet'}
            onPress={() => toggle(contact.deviceId)}
            testID={`pick-${nameOf(contact)}`}
          />
        </View>
      ))}
      <View style={styles.wrap}>
        <Button
          title={`Propose to ${picked.length}`}
          disabled={!props.online || !enough}
          onPress={() => props.onCreate(picked)}
          testID="create-group"
        />
      </View>
      <Text style={styles.help}>
        {!props.online ? 'Connect to propose a group. ' : ''}
        {enough ? '' : `Choose at least ${GROUP_MIN_MEMBERS - 1} people.`}
      </Text>
    </ScrollView>
  );
}
