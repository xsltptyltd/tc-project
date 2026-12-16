// The one thread: everything said to this person and by them, whoever it is with, in the
// order it happened (PROJECT.md, "One thread"). Each message says who it is from or to.
// Messages live only in this app's memory, for as long as it runs: the backend deleted
// each one when it was received (design/DECISIONS.md D9).
//
// Who a message goes to is chosen by the person, shown beside what they type, and never
// changed by the app: not when someone else writes, not by a guess when there is one
// contact. Until someone is chosen nothing can be sent.
//
// The destination is a person or a group — a circle of people, only a way to write to several at
// once (design/DECISIONS.md D29): chosen in the same drawer, shown with the people it will reach.
// A message says which group it was said in, if it was; nothing is a thread of its own.
//
// Which of their messages are on screen is reported, so that the app can tell them they
// were read (D26): received is not read — a message is read once it has been shown.
import { useEffect, useRef, useState } from 'react';
import { FlatList, Image, Pressable, Text, TextInput, View } from 'react-native';
import { byName, nameOf, type Contact, type GroupView } from 'tc-client';
import { Button } from './Button';
import type { KeptFile } from './platform/files';
import { styles } from './styles';

/** A file in a message: what the sender says of it, and where this phone is with it. */
export interface FileLine {
  /** The sender's name for it, already made safe to show and to keep it under. */
  name: string;
  /** in bytes, as the sender says */
  size: number;
  type?: string;
  /**
   * `offered`: sent to this phone, not fetched yet. `getting`: being downloaded and
   * verified. `kept`: here, until the app closes. `failed`: could not be had — `problem`
   * says why, and `again` whether trying again can help.
   */
  state: 'offered' | 'getting' | 'kept' | 'failed';
  problem?: string;
  again?: boolean;
  kept?: KeptFile;
  /** A file of mine: their phone said it has it — downloaded, verified, kept (D26). */
  had?: boolean;
}

/** Where the next message goes: one person, or everyone in a group. Chosen by the person. */
export type Target = { kind: 'contact'; contact: Contact } | { kind: 'group'; group: GroupView };
/** What the person chose, as the app keeps it: the contact's device id, or the group's ref. */
export type TargetChoice = { kind: 'contact'; deviceId: string } | { kind: 'group'; ref: string };

/** One person a message to a group went to (D29): each has a message of its own, so a receipt of its own. */
export interface Recipient {
  name: string;
  /** the message id, once the server accepted it for them */
  id?: string;
  read?: boolean;
  /** their phone downloaded, verified and kept the file (D26) */
  had?: boolean;
  /** not sent to them: why, in words */
  failed?: string;
}

export interface Line {
  /** theirs: the message id; mine: made up when written, before there is one */
  key: string;
  /** The contact it came from, or went to: a device id. */
  with: string;
  mine: boolean;
  text: string;
  /**
   * The group it was said in (D29). `name` is this phone's name for it — only if it is in that group
   * and the sender is too; without, it says it was said in a group this phone is not in.
   */
  group?: { ref: string; name?: string };
  /** A message of mine to a group: who it went to, and what each said of it. */
  recipients?: Recipient[];
  /** mine, once the server accepted it: its message id, which a read receipt names (D26) */
  id?: string;
  /** shown under a message of mine: sending, sent, read, or why it failed */
  note?: string;
  /**
   * Not a message: something that happened — a message of mine, sent before the app was
   * last opened, read now by `with` (D26). Shown small, and never reported as read.
   */
  info?: boolean;
  file?: FileLine;
}

/** What FlatList says of a line on screen; named `ViewToken` or `ListViewToken` by React Native versions. */
interface Shown {
  item: Line;
  isViewable: boolean;
}

/**
 * How long, and how much of, a message must be on screen to count as seen: most of it,
 * for a moment — not a line scrolled past.
 */
const SEEN = { itemVisiblePercentThreshold: 60, minimumViewTime: 500 };

/** What an <Image> can show. Anything else is a name and a size. */
const SHOWN_AS_IMAGE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileBubble(props: { line: Line; file: FileLine; online: boolean; onGet(): void; onOpen(): void }) {
  const { file, line } = props;
  const image = file.kept && file.type !== undefined && SHOWN_AS_IMAGE.includes(file.type);
  return (
    <View testID={`file-${file.state}`}>
      {image && (
        <Image
          source={{ uri: file.kept!.uri }}
          style={styles.picture}
          resizeMode="contain"
          accessibilityLabel={file.name}
          testID="picture"
        />
      )}
      <Text style={styles.bubbleText}>
        {file.name} · {fileSize(file.size)}
      </Text>
      {file.state === 'getting' && <Text style={styles.note}>getting it…</Text>}
      {file.state === 'kept' && !line.mine && (
        <Text style={styles.note}>verified; kept until the app closes, and gone from the server for you</Text>
      )}
      {file.state === 'failed' && <Text style={styles.note}>not received: {file.problem}</Text>}
      {line.mine && file.had && (
        <Text style={styles.note} testID="file-had">
          they have the file
        </Text>
      )}
      <View style={styles.row}>
        {!line.mine && (file.state === 'offered' || (file.state === 'failed' && file.again)) && (
          <Button
            title={file.state === 'failed' ? 'Try again' : 'Get it'}
            disabled={!props.online}
            onPress={props.onGet}
            testID="get-file"
          />
        )}
        {file.state === 'kept' && <Button title="Open" kind="quiet" onPress={props.onOpen} testID="open-file" />}
      </View>
    </View>
  );
}

export function ThreadScreen(props: {
  lines: Line[];
  contacts: Contact[];
  /** The groups this phone is in. */
  groups: GroupView[];
  /** Who the next message goes to, if someone was chosen. */
  target: Target | undefined;
  /** The person chose who to write to. */
  onTarget(choice: TargetChoice): void;
  online: boolean;
  onSend(text: string): void;
  /** Choose a file and send it. */
  onSendFile(): void;
  /** Download, verify and keep the file of the message `key`. */
  onGetFile(key: string): void;
  onOpenFile(key: string): void;
  /** Their messages on screen now, by key; empty once this screen is gone. */
  onSeen(keys: string[]): void;
}) {
  const [draft, setDraft] = useState('');
  const [choosing, setChoosing] = useState(false);
  const list = useRef<FlatList<Line>>(null);
  const names = new Map(props.contacts.map((contact) => [contact.deviceId, nameOf(contact)]));
  const canWrite = props.online && props.target !== undefined;

  // FlatList wants the same callback for as long as it lives: it calls the latest onSeen.
  const onSeen = useRef(props.onSeen);
  onSeen.current = props.onSeen;
  const seen = useRef(({ viewableItems }: { viewableItems: Shown[] }) =>
    onSeen.current(
      viewableItems.filter((v) => v.isViewable && v.item && !v.item.mine && !v.item.info).map((v) => v.item.key),
    ),
  ).current;
  useEffect(() => () => onSeen.current([]), []);

  function send() {
    const text = draft.trim();
    if (!text || !canWrite) return;
    setDraft('');
    props.onSend(text);
  }

  function choose(choice: TargetChoice) {
    props.onTarget(choice);
    setChoosing(false);
  }
  const targetName = props.target ? (props.target.kind === 'contact' ? nameOf(props.target.contact) : props.target.group.name) : undefined;

  return (
    <View style={styles.flex}>
      <FlatList
        ref={list}
        style={styles.flex}
        contentContainerStyle={styles.list}
        data={props.lines}
        keyExtractor={(line) => line.key}
        onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
        viewabilityConfig={SEEN}
        onViewableItemsChanged={seen}
        ListEmptyComponent={
          <Text style={styles.empty}>Nothing said. Nothing is kept once the app is closed.</Text>
        }
        renderItem={({ item }) => {
          const name = names.get(item.with) ?? '?';
          const inGroup = item.group ? ` · in ${item.group.name ?? 'a group you are not in'}` : '';
          if (item.info) {
            return (
              <Text style={styles.info} testID="info">
                {name} {item.text}
              </Text>
            );
          }
          const bubble = (
            <>
              <Text style={styles.who} testID={item.mine ? 'to' : 'from'}>
                {item.mine ? `to ${item.recipients ? (item.group?.name ?? 'a group') : name}` : `${name}${inGroup}`}
              </Text>
              {item.file && (
                <FileBubble
                  line={item}
                  file={item.file}
                  online={props.online}
                  onGet={() => props.onGetFile(item.key)}
                  onOpen={() => props.onOpenFile(item.key)}
                />
              )}
              {item.text !== '' && <Text style={styles.bubbleText}>{item.text}</Text>}
              {item.note && <Text style={styles.note}>{item.note}</Text>}
            </>
          );
          // Pressing what someone said chooses them to write to — or the group it was said in, when this
          // phone is in it: the person's own act.
          const group = item.group?.name !== undefined ? props.groups.find((g) => g.ref === item.group!.ref) : undefined;
          return item.mine ? (
            <View style={[styles.bubble, styles.mine]}>{bubble}</View>
          ) : (
            <Pressable
              style={[styles.bubble, styles.theirs]}
              onPress={() => choose(group ? { kind: 'group', ref: group.ref } : { kind: 'contact', deviceId: item.with })}
              testID="reply"
            >
              {bubble}
            </Pressable>
          );
        }}
      />

      {choosing && (
        <View style={styles.drawer} testID="targets">
          <Text style={styles.label}>Write to</Text>
          {props.contacts.length === 0 && (
            <Text style={styles.help}>Nobody yet. Add someone under “People”, when you are together.</Text>
          )}
          {byName(props.contacts).map((contact) => (
            <Pressable
              key={contact.deviceId}
              style={[styles.drawerRow, props.target?.kind === 'contact' && contact.deviceId === props.target.contact.deviceId && styles.drawerRowChosen]}
              onPress={() => choose({ kind: 'contact', deviceId: contact.deviceId })}
              testID={`target-${nameOf(contact)}`}
            >
              <Text style={styles.contactName}>{nameOf(contact)}</Text>
              {contact.alias !== undefined && <Text style={styles.contactLabel}>{contact.label}</Text>}
            </Pressable>
          ))}
          {props.groups.length > 0 && <Text style={styles.label}>Groups — a message goes to each person in it</Text>}
          {props.groups.map((group) => (
            <Pressable
              key={group.ref}
              style={[
                styles.drawerRow,
                props.target?.kind === 'group' && props.target.group.ref === group.ref && styles.drawerRowChosen,
              ]}
              onPress={() => choose({ kind: 'group', ref: group.ref })}
              testID={`target-group-${group.name}`}
            >
              <Text style={styles.contactName}>{group.name}</Text>
              <Text style={styles.contactLabel}>{group.members.map((m) => m.name).join(', ')}</Text>
            </Pressable>
          ))}
        </View>
      )}

      <View style={styles.row}>
        <Pressable
          style={[styles.target, props.target === undefined && styles.targetNone]}
          onPress={() => setChoosing(!choosing)}
          testID="target"
        >
          <Text style={[styles.targetText, props.target === undefined && styles.targetNoneText]} numberOfLines={1}>
            {targetName !== undefined ? `To: ${targetName}` : 'To: choose'} {choosing ? '▴' : '▾'}
          </Text>
        </Pressable>
        <View style={styles.flex} />
        <Button title="File" kind="quiet" disabled={!canWrite} onPress={props.onSendFile} testID="send-file" />
      </View>
      {props.target?.kind === 'group' && (
        // Who it will reach — this phone's own list of the group, which others may not share.
        <Text style={styles.help} testID="recipients">
          Reaches: {props.target.group.members.map((m) => m.name).join(', ')}
        </Text>
      )}
      <View style={[styles.row, { paddingVertical: 8 }]}>
        <TextInput
          style={[styles.input, styles.flex]}
          value={draft}
          onChangeText={setDraft}
          placeholder={
            !props.online ? 'Connect to write' : targetName !== undefined ? `Message to ${targetName}` : 'Choose who to write to'
          }
          editable={canWrite}
          onSubmitEditing={send}
          testID="draft"
        />
        <Button title="Send" disabled={!canWrite || draft.trim() === ''} onPress={send} testID="send" />
      </View>
    </View>
  );
}
