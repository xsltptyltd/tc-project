// The basic app: add someone in person with a code, see who you have, write to them,
// rename them, remove them. Everything said is in one thread, whoever it is with; who a
// message goes to is chosen by the person, never by the app (src/ThreadScreen.tsx). Only people added this way can be written to, and only
// their messages are shown (design/DECISIONS.md D19, D20).
//
// Read receipts (D26): a message is acknowledged as soon as the phone has it (D9), but
// only said to be read once it has been on screen — the thread open, the app in front.
// Their phone then marks it read under the message, and so does this one for theirs.
// A file has a receipt of its own: said once it is downloaded, verified and kept here,
// and shown under a file sent from here once they have it. Reading is not having.
//
// Files too: one chosen on the phone is encrypted here and sent in a message; one received
// is downloaded, verified, decrypted and kept until the app closes (D22–D24).
//
// Not here yet: the QR code and camera (the code is text for now), and Bluetooth — a
// room, set by hand, stands in for being side by side (src/room.ts).
//
// It also runs as a web page, for development without a phone (`npm run web`): what
// differs between a phone and a browser is in src/platform/.
import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, KeyboardAvoidingView, Platform, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  AliasRefused,
  ContactList,
  describeReadEarlier,
  FILE_IN_MEMORY_MAX_BYTES,
  FileTransferError,
  nameOf,
  NotAContact,
  ProximityUnavailable,
  receiveFileBytes,
  RecentIds,
  REMEMBERED_IDS,
  safeFileName,
  sendFileBytes,
  ServerError,
  TcClient,
  textInvitationCodec,
  type Contact,
  type OpenInvitation,
} from 'tc-client';
import { FileRejected, type Identity } from 'tc-crypto';
import { InitialsSchema, type FileAttachment } from 'tc-protocol';
import { Button } from './src/Button';
import { ContactScreen } from './src/ContactScreen';
import { fetchBytes, forgetKeptFiles, keepFile, openFile, pickFile } from './src/platform/files';
import { storageIsSecure } from './src/platform/storage';
import { secureContactBook, secureSentBook } from './src/contact-book';
import { ContactsScreen } from './src/ContactsScreen';
import { loadOrCreateIdentity } from './src/identity';
import { MeetScreen } from './src/MeetScreen';
import { roomProximity } from './src/room';
import { loadSettings, saveSettings, type Settings } from './src/settings';
import { SettingsScreen } from './src/SettingsScreen';
import { styles } from './src/styles';
import { fileSize, ThreadScreen, type FileLine, type Line } from './src/ThreadScreen';

type Status = 'starting' | 'offline' | 'connecting' | 'online';

/**
 * A file this small is fetched as soon as its message arrives, like a picture in any
 * chat. A larger one waits for the person to ask: nothing large is downloaded unasked.
 */
const FETCHED_UNASKED_BYTES = 5 * 1024 * 1024;

type Screen =
  | { name: 'thread' }
  | { name: 'contacts' }
  | { name: 'contact'; deviceId: string }
  | { name: 'meet' }
  | { name: 'settings' };

export default function App() {
  const [identity, setIdentity] = useState<Identity>();
  const [settings, setSettings] = useState<Settings>();
  const [status, setStatus] = useState<Status>('starting');
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [screen, setScreen] = useState<Screen>({ name: 'thread' });
  const [contacts, setContacts] = useState<Contact[]>([]);
  // Everything said, with anyone, in the order it happened. Only in memory: nothing is
  // kept (D9).
  const [lines, setLines] = useState<Line[]>([]);
  // Who the next message goes to: the person's choice, never changed for them. Nobody
  // until they choose.
  const [target, setTarget] = useState<string>();
  const [open, setOpen] = useState<{ invitation: OpenInvitation; until: number }>();
  const [busy, setBusy] = useState(false);
  // Their messages on screen now, by key, as the thread reports them; and whether the app
  // is in front — a thread left open behind the lock screen is not being read.
  const [onScreen, setOnScreen] = useState<string[]>([]);
  const [active, setActive] = useState(AppState.currentState === 'active');

  const client = useRef<TcClient | undefined>(undefined);
  // What each received file needs to be fetched — its id, key and check value — and who
  // sent it, by the key of its message. Only in memory, like the messages: closed, the
  // app has no key left, and the file can no longer be read by anyone.
  const attachments = useRef(new Map<string, { file: FileAttachment; from: string }>()).current;
  // The keys this phone met in person: the only ones it writes to or shows (D20).
  const book = useRef(secureContactBook()).current;
  // What this phone sent, and to whom: the only messages a read receipt is believed for (D26).
  const sent = useRef(secureSentBook()).current;
  const list = useRef(new ContactList(book)).current;
  // What the listeners below need to know, whenever they are called.
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const openRef = useRef(open);
  openRef.current = open;
  // Messages of mine their phone said were read — the most recent only — in case that
  // comes before this phone has put the message's id on its line.
  const readEarly = useRef(new RecentIds(REMEMBERED_IDS)).current;
  // The same for files of mine their phone said it has.
  const hadEarly = useRef(new RecentIds(REMEMBERED_IDS)).current;
  // Messages sent before this moment have no line any more: nothing is kept (D9). A
  // receipt for one — read while this phone was away, or before the app was last
  // opened — is told as a line of its own instead (D26).
  const openedAt = useRef(Math.floor(Date.now() / 1000)).current;

  const refreshContacts = async () => setContacts(await book.list());

  function say(message: { problem?: string; notice?: string }) {
    setProblem(message.problem);
    setNotice(message.notice);
  }

  function closeInvitation() {
    openRef.current?.invitation.close();
    setOpen(undefined);
  }

  /** Changes one message on screen, if it is still there. */
  function updateLine(key: string, change: (line: Line) => Line) {
    setLines((all) => all.map((line) => (line.key === key ? change(line) : line)));
  }
  const updateFile = (key: string, file: Partial<FileLine>) =>
    updateLine(key, (line) => (line.file ? { ...line, file: { ...line.file, ...file } } : line));

  /** Takes off the screen everything said with a contact who is gone. */
  function forgetContact(deviceId: string) {
    setLines((all) => {
      for (const line of all) if (line.with === deviceId) attachments.delete(line.key);
      return all.filter((line) => line.with !== deviceId);
    });
    setTarget((chosen) => (chosen === deviceId ? undefined : chosen));
  }

  function go(next: Screen) {
    if (screenRef.current.name === 'meet' && next.name !== 'meet') closeInvitation();
    say({});
    setScreen(next);
  }

  useEffect(() => {
    void (async () => {
      try {
        // Files kept by the app the last time it ran: gone, like its messages (D9).
        forgetKeptFiles();
        const [loaded, stored] = await Promise.all([loadOrCreateIdentity(), loadSettings()]);
        setIdentity(loaded);
        setSettings(stored);
        await refreshContacts();
        setStatus('offline');
        // Nobody can be added, or add you, without initials: ask for them first.
        if (stored.initials === '') setScreen({ name: 'settings' });
      } catch (error) {
        setProblem(`Could not start: ${describe(error)}`);
      }
    })();
    return () => void client.current?.close();
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => subscription.remove();
  }, []);

  // Tell them what has been seen: their messages on screen, in the thread, with the app in
  // front (D26) — each sender told of its own messages only. The client sends each once,
  // and only for messages it received from them.
  const threadShown = screen.name === 'thread';
  const online = status === 'online';
  useEffect(() => {
    const current = client.current;
    if (!current || !online || !active || !threadShown) return;
    const seen = new Map<string, string[]>();
    for (const line of lines) {
      if (line.mine || line.info || !onScreen.includes(line.key)) continue;
      seen.set(line.with, [...(seen.get(line.with) ?? []), line.key]);
    }
    // If it cannot be said now, it is said when this effect runs again: online again, say.
    for (const [from, keys] of seen) current.markRead(from, keys).catch(() => {});
  }, [lines, onScreen, threadShown, online, active]);

  // The phone's back button goes back a screen, and leaves the app from the thread.
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (screenRef.current.name === 'thread') return false;
      go(back(screenRef.current));
      return true;
    });
    return () => subscription.remove();
  }, []);

  function change(next: Partial<Settings>) {
    if (!settings) return;
    const updated = { ...settings, ...next };
    setSettings(updated);
    void saveSettings(updated);
  }

  async function connect() {
    if (!identity || !settings) return;
    say({});
    setStatus('connecting');
    const url = settings.serverUrl.trim();
    const next = new TcClient(identity, url, book, sent);
    next.onMessage((message) => {
      const { file } = message;
      const line: Line = { key: message.id, with: message.from, mine: false, text: message.text };
      if (file) {
        attachments.set(message.id, { file, from: message.from });
        const tooLarge = file.size > FILE_IN_MEMORY_MAX_BYTES;
        line.file = {
          name: safeFileName(file.name, file.id),
          size: file.size,
          ...(file.type && { type: file.type }),
          state: tooLarge ? 'failed' : 'offered',
          ...(tooLarge && { problem: `too large for this app yet (${fileSize(FILE_IN_MEMORY_MAX_BYTES)} at most)` }),
        };
      }
      // Shown in the thread. Who the person is writing to does not change.
      setLines((all) => [...all, line]);
      if (file && file.size <= FETCHED_UNASKED_BYTES) void getFile(message.id);
    });
    next.onRead(({ from, messages }) => {
      const sentSinceOpened = messages.filter((m) => m.sentAt >= openedAt).map((m) => m.id);
      const sentBefore = messages.filter((m) => m.sentAt < openedAt);
      for (const id of sentSinceOpened) readEarly.add(id);
      setLines((all) => [
        ...all.map((line) =>
          line.mine && line.id !== undefined && sentSinceOpened.includes(line.id) ? { ...line, note: 'read' } : line,
        ),
        // Who read is said by the thread, from `with`, like the name on any message.
        ...describeReadEarlier(sentBefore.map((m) => m.sentAt)).map((what, at) => ({
          key: `read-${sentBefore[0]!.id}-${at}`,
          with: from,
          mine: false,
          info: true,
          text: `read ${what}.`,
        })),
      ]);
    });
    next.onDownloaded(({ from, files }) => {
      const sentSinceOpened = files.filter((f) => f.sentAt >= openedAt).map((f) => f.id);
      const sentBefore = files.filter((f) => f.sentAt < openedAt);
      for (const id of sentSinceOpened) hadEarly.add(id);
      setLines((all) => [
        ...all.map((line) =>
          line.mine && line.file && line.id !== undefined && sentSinceOpened.includes(line.id)
            ? { ...line, file: { ...line.file, had: true } }
            : line,
        ),
        ...describeReadEarlier(sentBefore.map((f) => f.sentAt), new Date(), 'file').map((what, at) => ({
          key: `had-${sentBefore[0]!.id}-${at}`,
          with: from,
          mine: false,
          info: true,
          text: `has ${what}.`,
        })),
      ]);
    });
    next.onInvitee((invitee) => {
      setOpen(undefined);
      void refreshContacts();
      setScreen({ name: 'thread' });
      say({ notice: `Added ${invitee.label}.` });
    });
    next.onForgedInvitee(() => {
      say({
        problem:
          'The server reported someone using your code with a key that was not sealed with it. ' +
          'Ignored, and nobody was added. The server may not be honest.',
      });
    });
    next.onContactRemoved((deviceId) => {
      // Dropped quietly: no message to the person (D5). What is on screen just follows.
      void refreshContacts();
      setNotice(undefined); // "Added …" must not outlive the contact
      forgetContact(deviceId);
      const viewing = screenRef.current;
      if (viewing.name === 'contact' && viewing.deviceId === deviceId) setScreen({ name: 'contacts' });
    });
    next.onClose(() => {
      if (client.current === next) {
        client.current = undefined;
        setOpen(undefined); // an invitation is forgotten with its connection
        setStatus('offline');
      }
    });
    try {
      await next.connect();
      client.current = next;
      setStatus('online');
      // Drop whoever removed this person while the app was closed (D21).
      if ((await next.syncContacts()) === 'refused') {
        say({
          problem:
            'The server knows none of your contacts. Your list was left as it is; ' +
            'if the server was restarted or replaced, meet again to write to them.',
        });
      }
      await refreshContacts();
    } catch (error) {
      if (client.current === next) return; // connected; only the sync failed
      setStatus('offline');
      setProblem(`${describe(error)} — is the server running at ${url}?`);
    }
  }

  async function invite() {
    const initials = InitialsSchema.safeParse(settings?.initials);
    if (!client.current || !settings || !initials.success) return;
    say({});
    setBusy(true);
    try {
      closeInvitation();
      const invitation = await client.current.invite(initials.data, roomProximity(settings.room));
      setOpen({ invitation, until: Date.now() + invitation.expiresIn * 1000 });
    } catch (error) {
      say({ problem: describe(error) });
    } finally {
      setBusy(false);
    }
  }

  async function accept(code: string) {
    const initials = InitialsSchema.safeParse(settings?.initials);
    if (!client.current || !settings || !initials.success) return;
    const invitation = textInvitationCodec.decode(code);
    if (!invitation) {
      say({ problem: 'That is not a code. Copy the whole code, starting with “tc1.”' });
      return;
    }
    say({});
    setBusy(true);
    try {
      const inviter = await client.current.accept(invitation, initials.data, roomProximity(settings.room));
      await refreshContacts();
      setScreen({ name: 'thread' });
      say({ notice: `Added ${inviter.label}.` });
    } catch (error) {
      const refused = error instanceof ServerError && error.code === 'invitation_invalid';
      say({
        problem: refused
          ? 'That code cannot be used: you are not in the same room as them, or it expired, or it was already used.'
          : describe(error),
      });
    } finally {
      setBusy(false);
    }
  }

  async function send(to: string, text: string) {
    if (!client.current) return;
    const key = `mine-${Date.now()}-${Math.random()}`;
    const update = (change: Partial<Line>) => updateLine(key, (line) => ({ ...line, ...change }));
    setLines((all) => [...all, { key, with: to, mine: true, text, note: 'sending…' }]);
    try {
      const { messageId } = await client.current.send(to, text);
      // Accepted by the server: all the server ever says (D14). "read" can only come from
      // their phone, once they have seen it (D26).
      update({ id: messageId, note: readEarly.has(messageId) ? 'read' : 'sent' });
    } catch (error) {
      const stranger =
        error instanceof NotAContact || (error instanceof ServerError && error.code === 'not_a_contact');
      update({
        note: stranger ? 'not sent: not one of your contacts — meet again to add each other' : `not sent: ${describe(error)}`,
      });
    }
  }

  /** Downloads, verifies and keeps the file of a received message, then tells the backend (D24). */
  async function getFile(key: string) {
    const waiting = attachments.get(key);
    if (!client.current || !waiting) return;
    const { file, from } = waiting;
    updateFile(key, { state: 'getting', problem: undefined });
    try {
      const bytes = await receiveFileBytes(client.current, file, fetchBytes);
      const kept = await keepFile(safeFileName(file.name, file.id), bytes, file.type);
      // Its key is not needed any more: the backend gives no link for it again.
      attachments.delete(key);
      updateFile(key, { state: 'kept', kept, size: bytes.length });
      // Its sender is told this phone has it: only now, verified and kept (D26). If that
      // cannot be said — the connection just went — it is not said later either.
      client.current?.markDownloaded(from, [key]).catch(() => {});
    } catch (error) {
      // A file the server no longer has for this phone, or that is not the sender's,
      // will not get better by asking again — and only a few links are given (D27).
      const final =
        error instanceof FileRejected ||
        error instanceof NotAContact ||
        (error instanceof ServerError && error.code !== 'unknown_connection');
      updateFile(key, { state: 'failed', problem: describeFileProblem(error), again: !final });
    }
  }

  /** Lets the person choose a file, and sends it: encrypted here, uploaded, its key in a message. */
  async function sendFile(to: string) {
    if (!client.current) return;
    say({});
    let picked;
    try {
      picked = await pickFile();
    } catch (error) {
      say({ problem: `Could not choose a file: ${describe(error)}` });
      return;
    }
    if (!picked) return;
    // Choosing a file takes the person out of the app for a moment, and a phone may drop
    // the connection meanwhile: connect again rather than fail.
    if (!client.current) await connect();
    if (!client.current) return; // connect() said why
    if (picked.size !== undefined && picked.size > FILE_IN_MEMORY_MAX_BYTES) {
      say({ problem: `${picked.name} is too large to send from this app yet: ${fileSize(FILE_IN_MEMORY_MAX_BYTES)} at most.` });
      return;
    }
    const key = `mine-${Date.now()}-${Math.random()}`;
    const name = safeFileName(picked.name, key);
    const file: FileLine = { name, size: picked.size ?? 0, ...(picked.type && { type: picked.type }), state: 'offered' };
    setLines((all) => [...all, { key, with: to, mine: true, text: '', note: 'encrypting…', file }]);
    const note = (text: string) => updateLine(key, (line) => ({ ...line, note: text }));
    try {
      const bytes = await picked.read();
      // Shown on this side too, from this phone's own copy.
      const kept = await keepFile(name, bytes, picked.type);
      updateFile(key, { state: 'kept', kept, size: bytes.length });
      note('sending…');
      const sent = await sendFileBytes(client.current, [to], { bytes, name, ...(picked.type && { type: picked.type }) }, '', fetchBytes);
      // Accepted by the server: all the server ever says (D14). That it was read, and that
      // they have the file, can only come from their phone (D26).
      const id = sent.messageIds[0]!;
      updateLine(key, (line) => ({
        ...line,
        id,
        note: readEarly.has(id) ? 'read' : 'sent',
        ...(line.file && hadEarly.has(id) && { file: { ...line.file, had: true } }),
      }));
    } catch (error) {
      const stranger =
        error instanceof NotAContact || (error instanceof ServerError && error.code === 'not_a_contact');
      note(stranger ? 'not sent: not one of your contacts — meet again to add each other' : `not sent: ${describeFileProblem(error)}`);
    }
  }

  function openKept(key: string) {
    const kept = lines.find((line) => line.key === key)?.file?.kept;
    if (kept) void openFile(kept).catch((error: unknown) => say({ problem: `Could not open it: ${describe(error)}` }));
  }

  async function setAlias(deviceId: string, alias: string | undefined): Promise<string | undefined> {
    try {
      await list.setAlias(deviceId, alias);
      await refreshContacts();
      return undefined;
    } catch (error) {
      if (error instanceof AliasRefused) return error.message;
      throw error;
    }
  }

  async function remove(contact: Contact) {
    if (!client.current) return;
    try {
      await client.current.removeContact(contact.deviceId);
      forgetContact(contact.deviceId);
      await refreshContacts();
      setScreen({ name: 'contacts' });
      say({ notice: `Removed ${nameOf(contact)}. You are no longer contacts, on either side.` });
    } catch (error) {
      say({ problem: `Not removed: ${describe(error)}` });
    }
  }

  const viewed = screen.name === 'contact' ? contacts.find((c) => c.deviceId === screen.deviceId) : undefined;
  // Someone removed since they were chosen is nobody: nothing can be sent to them.
  const writingTo = contacts.find((c) => c.deviceId === target);
  const title =
    screen.name === 'thread'
      ? 'tap-chat'
      : screen.name === 'contacts'
        ? 'People'
        : screen.name === 'meet'
          ? 'Add someone'
          : screen.name === 'settings'
            ? 'Settings'
            : viewed
              ? nameOf(viewed)
              : '';

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.screen}>
        <StatusBar style="dark" />
        <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={styles.header}>
            {screen.name !== 'thread' && (
              <Button title="‹ Back" kind="quiet" onPress={() => go(back(screen))} testID="back" />
            )}
            <View style={styles.flex}>
              <Text style={styles.title} numberOfLines={1} testID="title">
                {title}
              </Text>
              {screen.name === 'thread' && settings?.initials !== '' && (
                <Text style={styles.subtitle}>you are {settings?.initials}</Text>
              )}
              {viewed?.alias !== undefined && <Text style={styles.subtitle}>{viewed.label}</Text>}
            </View>
            <Text style={[styles.status, online && styles.statusOnline]} testID="status">
              {status}
            </Text>
          </View>

          {!storageIsSecure && screen.name === 'settings' && (
            <Text style={styles.problem} testID="insecure">
              Running in a browser, for development: this identity and its contacts are kept in the page’s
              storage, unprotected. Do not use it as a real one.
            </Text>
          )}
          {screen.name === 'thread' && (
            <View style={styles.row}>
              <Button
                title={online ? 'Disconnect' : status === 'connecting' ? 'Connecting…' : 'Connect'}
                disabled={status === 'starting' || status === 'connecting'}
                onPress={() => (online ? void client.current?.close() : void connect())}
                testID="connect"
              />
              <Button title="People" kind="quiet" onPress={() => go({ name: 'contacts' })} testID="people" />
              <Button title="Settings" kind="quiet" onPress={() => go({ name: 'settings' })} testID="settings" />
            </View>
          )}
          {problem && (
            <Text style={styles.problem} testID="problem">
              {problem}
            </Text>
          )}
          {notice && (
            <Text style={styles.notice} testID="notice">
              {notice}
            </Text>
          )}

          {screen.name === 'contacts' && (
            <ContactsScreen
              contacts={contacts}
              online={online}
              onOpen={(contact) => go({ name: 'contact', deviceId: contact.deviceId })}
              onAdd={() => go({ name: 'meet' })}
            />
          )}
          {screen.name === 'meet' && settings && (
            <MeetScreen
              online={online}
              initials={settings.initials}
              room={settings.room}
              onRoomChange={(room) => change({ room })}
              open={open}
              onInvite={() => void invite()}
              onAccept={(code) => void accept(code)}
              busy={busy}
            />
          )}
          {screen.name === 'settings' && settings && (
            <SettingsScreen
              deviceId={identity?.deviceId}
              initials={settings.initials}
              onInitialsChange={(initials) => change({ initials })}
              serverUrl={settings.serverUrl}
              onServerUrlChange={(serverUrl) => change({ serverUrl })}
              offline={status === 'offline'}
            />
          )}
          {screen.name === 'contact' && viewed && (
            <ContactScreen
              key={viewed.deviceId}
              contact={viewed}
              online={online}
              onWrite={() => {
                setTarget(viewed.deviceId);
                go({ name: 'thread' });
              }}
              onTakeBack={() => client.current?.unsend(viewed.deviceId)}
              onAlias={(alias) => setAlias(viewed.deviceId, alias)}
              onRemove={() => void remove(viewed)}
            />
          )}
          {screen.name === 'thread' && (
            <ThreadScreen
              lines={lines}
              contacts={contacts}
              target={writingTo}
              onTarget={setTarget}
              online={online}
              onSend={(text) => writingTo && void send(writingTo.deviceId, text)}
              onSendFile={() => writingTo && void sendFile(writingTo.deviceId)}
              onGetFile={(key) => void getFile(key)}
              onOpenFile={openKept}
              onSeen={setOnScreen}
            />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

/** Where "Back" goes: from one contact to the list of them, from anything else to the thread. */
function back(from: Screen): Screen {
  return from.name === 'contact' ? { name: 'contacts' } : { name: 'thread' };
}

/** Why a file could not be sent or received, in words for the person. */
function describeFileProblem(error: unknown): string {
  if (error instanceof FileRejected) return 'it is not the file that was sent — altered on the way, so nothing was kept';
  if (error instanceof FileTransferError) return error.message;
  if (error instanceof ServerError) {
    if (error.code === 'file_invalid') {
      return 'the server has no such file for you: expired, already received, asked for too many times, or its sender removed you';
    }
    if (error.code === 'files_unavailable') return 'this server keeps no files';
  }
  return describe(error);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
