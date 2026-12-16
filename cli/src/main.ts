// Command-line client for local development. Identities are stored unencrypted in
// ./.tc/<name>.json — fine for trying things out, not for real use.
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { FileRejected, generateIdentity, init, isFileCheck, isFileKey } from 'tc-crypto';
import {
  DeviceIdSchema,
  FileIdSchema,
  FileSizeSchema,
  GROUP_MAX_MEMBERS,
  GROUP_MIN_MEMBERS,
  INITIALS_MAX_LENGTH,
  type DeviceId,
  type GroupRef,
  type Initials,
} from 'tc-protocol';
import {
  AliasRefused,
  ContactList,
  GroupNicknameRefused,
  GroupRefused,
  NotAContact,
  ProximityUnavailable,
  ServerError,
  TcClient,
  textInvitationCodec,
  type Contact,
  type SyncOutcome,
} from 'tc-client';
import {
  DELETE_COMMAND,
  DELETED_LINE,
  FILE_COMMAND,
  establishedLines,
  groupFileSentLines,
  groupSentLines,
  matchGroup,
  TO_COMMAND,
  groupChangeLine,
  groupInviteLines,
  groupResultLine,
  invitationLines,
  groupListLines,
  groupsHeading,
  groupStatusLine,
  incomingLine,
  joinNames,
  parseLine,
  removalLines,
  proposedLines,
  savedLine,
  SEEN_COMMAND,
  seenLine,
} from './commands';
import {
  decryptedPathFor,
  decryptFileAt,
  encryptedPathFor,
  encryptFileAt,
  FileCommandError,
  fileNote,
  joinValues,
} from './file-crypto';
import { receiveFile, sendFile, sendFileToGroup } from './file-transfer';
import { contactLines } from './listing';
import { ChatReceipts } from './chat-receipts';
import { parseInitials, Profiles, type Profile } from './profile';
import { ROOM_VARIABLE, roomProximity } from './room';

const USAGE = `usage:
  cli init <name>                  create an identity and print its device id
  cli id <name>                    print the device id
  cli initials <name> [initials]   set your initials (1 to ${INITIALS_MAX_LENGTH} letters), or print them
  cli invite <name>                show an invitation code and wait for someone to accept it
  cli accept <name> <code>         accept the invitation code shown by someone else;
                                   you are then contacts, and only contacts can write
  cli contacts <name>              list the contacts met in person — the only keys ever used —
                                   by alias, or by label (initials, numbered if taken: BB2)
  cli alias <name> <contact> <alias>   call a contact something else, on this device only
  cli unalias <name> <contact>     back to the contact's label
  cli remove <name> <contact>      stop being contacts, on both sides: you disappear from
                                   their list too, and messages waiting between you are deleted.
                                   Groups you share: you leave them — unless you made them, and
                                   then they are taken out instead. The others in a group are told
  cli chat <name> (--to <contact> | --group <group>) [--with-receipt]
                                   connect; each line typed is sent, incoming lines are printed;
                                   "${TO_COMMAND} <contact or group>" changes who the next lines go to —
                                   the terminal's dropdown; what comes in is from anyone, and says
                                   which group it was said in, if it was;
                                   "${DELETE_COMMAND}" takes back the messages they have not received
                                   yet — not that you read theirs: read receipts stay;
                                   "${FILE_COMMAND} <path>" sends them a file; files sent to you are
                                   saved in .tc/received/<name>/;
                                   "${SEEN_COMMAND}" tells them you have seen what was printed, have
                                   the files saved, and seen the group invitations — or, with
                                   --with-receipt, that is said
                                   by itself as they come; yours show "> read" and "> XX has"
                                   once they say so — while you were away, the next time you chat
  cli send-file <name> --to <contact> [--to <contact>...] <file> [--text <text>]
                                   send a file, encrypted once and uploaded once, in a message
                                   to each; it waits for them if they are offline
  cli upload-link <name> --to <contact> --size <bytes>
                                   a link to upload a file of exactly that size for a contact,
                                   and the file id to give them; only between contacts
  cli download-link <name> <file id>   a link to download a file a contact sent you
  cli group-create <name> --to <contact> --to <contact> [--to <contact>...]
                                   propose a group of you and at least ${GROUP_MIN_MEMBERS - 1} others (${GROUP_MAX_MEMBERS} people
                                   at most) and send each an invitation to join it. It has no
                                   name to choose: everyone sees the initials, or nicknames,
                                   of all its members — "AZ - BB - CD". A group is made of
                                   people who have all met each other: you can only ask your
                                   own contacts, and each of them checks, on their own device,
                                   that they know everyone else.
                                   Nobody else is asked, the server included — it sees only
                                   messages. Invitations show in "cli chat", and wait a day.
                                   If someone has not met everyone else in it, their device
                                   says so by itself, and the group cannot be created: all
                                   or nothing. You see it in "cli chat" or "cli groups", once
                                   they are online — a group is pending until then. Each
                                   invitation someone has seen, and said so with "> seen", shows too
  cli groups <name>                list the groups you proposed — pending, created (everyone
                                   joined), cannot be created (and why), or expired — and the
                                   groups you are in
  cli invitations <name>           list the group invitations you hold: to answer, and what came
                                   of the others. They are kept until answered, or a day old
  cli join <name> <group id>       join a group you were invited to (any unique start of its id);
                                   you can only join one you have met everyone in. The group is
                                   created when everyone has, and its creator tells you
  cli decline <name> <group id>    say no: the creator is told, and the group cannot be created
  cli group-send <name> <group> <text>
                                   say something to a group you are in: one message to each
                                   member, encrypted for each. <group> is its nickname, its
                                   members' names, or the start of its id (4 characters at least)
  cli group-send-file <name> <group> <file> [--text <text>]
                                   share a file with a group: encrypted once, with one key for
                                   all its members, and uploaded once; the key goes to each in a
                                   message of its own, encrypted for each, and each downloads it
                                   when they can — a day at most. Not encrypted for each member.
                                   Files received are saved in .tc/received/<name>/, and the
                                   sender hears, member by member, who has it
  cli group-nickname <name> <group> [nickname]
                                   call a group something else, on this device only — nobody
                                   else, and not the server, ever knows it; without a nickname,
                                   take it away. No connection needed
  cli group-leave <name> <group>   leave a group; the others are told and take you out. Anyone
                                   can, the creator too
  cli group-delete <name> <group>  delete a group, for everyone: only its creator can. To have it
                                   again, make a new one: every member checks it afresh
  cli encrypt-file <file> [--out <path>]
                                   encrypt a file with a new key of its own, to <file>.enc;
                                   prints the key and check value the receiver needs
  cli decrypt-file --key <key> --check <check> <file> [--out <path>]
                                   decrypt it, only if nothing in it was changed; writes
                                   <file> without .enc, never over an existing file
  <contact> is an alias, a label or a device id; quote an alias with spaces in it.
  A file waits for each receiver until they have it, a day at most. An upload link lasts
  2 minutes; a download link 30 seconds, and you are given 3 for one file, no more.

environment:
  TC_URL   websocket url (default ws://127.0.0.1:8787)
  ${ROOM_VARIABLE}  the room you are in, required to invite or accept: both sides must set
           the same one. Never sent anywhere. Stands in for Bluetooth proximity.
  how long an invitation lasts is the server's setting: INVITATION_TTL_SECONDS (default 20)`;

/** How long `cli groups` waits, once connected, for the answers that were waiting for it. */
const WAITING_ANSWERS_MS = 500;

const profiles = new Profiles(join(process.cwd(), '.tc'));
const serverUrl = () => process.env.TC_URL ?? 'ws://127.0.0.1:8787';

function load(name: string): Profile {
  try {
    return profiles.load(name);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function initialsOf(name: string, profile: Profile): Initials {
  if (!profile.initials) fail(`"${name}" has no initials yet — run: cli initials ${name} <initials>`);
  return profile.initials;
}

/** Runs `step`, turning "no proximity" into its own clear message. */
async function nearby<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof ProximityUnavailable) fail(error.message);
    throw error;
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * A client that trusts exactly the keys in this profile's contact book (D20), believes
 * read receipts only for what this profile recorded sending (D26), and answers to a group
 * only for what this profile proposed (D28).
 */
function clientFor(name: string, profile: Profile): TcClient {
  const client = new TcClient(
    profile,
    serverUrl(),
    profiles.contactBook(name),
    profiles.sentBook(name),
    profiles.proposalBook(name),
    profiles.invitationBook(name),
    profiles.groupBook(name),
  );
  // This person's own name in the names of their groups (D28).
  if (profile.initials) client.setOwnInitials(profile.initials);
  return client;
}

/**
 * What a group says to this person, printed as it comes (D28): what the people they asked
 * answered — that they joined, declined, cannot join, saw it — and how a group they were
 * invited to ended. Register before connecting: what waited on the server comes at once.
 */
function listenToGroups(client: TcClient): void {
  client.onGroupStatus((status, from, what) => console.log(groupStatusLine(status, from, what)));
  client.onGroupResult((invitation, result) => console.log(groupResultLine(invitation, result)));
  client.onGroupChange((change) => {
    const line = groupChangeLine(change);
    if (line) console.log(line);
  });
}

/** Connected, with contacts the other side removed meanwhile dropped (D21). */
async function connected(name: string, profile: Profile): Promise<TcClient> {
  const client = clientFor(name, profile);
  await client.connect();
  warnIfRefused(await client.syncContacts());
  return client;
}

/** A sync that would have emptied the list is not followed: say so (D21). */
function warnIfRefused(outcome: SyncOutcome): void {
  if (outcome !== 'refused') return;
  console.error('warning: the server knows none of your contacts. Your list was left as it is;');
  console.error('  if the server was restarted or replaced, meet again to write to them.');
}

/** Where `cli chat` keeps the files `name` receives. */
const receivedDir = (name: string) => join(process.cwd(), '.tc', 'received', name);

/** Why a file could not be sent or received, in a few words. */
function describeFileError(error: unknown): string {
  if (error instanceof FileRejected) return `${error.message} — nothing was kept`;
  if (error instanceof FileCommandError) return error.message;
  if (error instanceof NotAContact) return 'they are not one of your contacts';
  if (error instanceof ServerError) {
    const reasons: Partial<Record<string, string>> = {
      file_invalid:
        'the server has no such file for you: expired, already received, asked for too many times, or its sender removed you',
      files_unavailable: 'this server keeps no files',
      not_a_contact: 'they are not one of your contacts',
    };
    return reasons[error.code] ?? error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** A path as it can be pasted into a shell. */
const shellPath = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

/** Runs a file command, turning what it refuses into a message. */
async function fileCommand(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FileRejected) fail(`refused, ${error.message} — nothing was written`);
    if (error instanceof FileCommandError) fail(error.message);
    throw error;
  }
}

/** `encrypt-file` and `decrypt-file`: no profile, no server — only a file and a key. */
async function fileCrypto(command: string, args: string[]): Promise<void> {
  let values: { out?: string; key?: string; check?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: joinValues(args, ['--key', '--check', '--out']),
      options: { out: { type: 'string' }, key: { type: 'string' }, check: { type: 'string' } },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
  }
  const [input] = positionals;
  if (!input || positionals.length !== 1) fail(USAGE);

  if (command === 'encrypt-file') {
    if (values.key !== undefined || values.check !== undefined) fail('encrypt-file makes a new key: give it none');
    const output = values.out ?? encryptedPathFor(input);
    await fileCommand(async () => {
      const { key, check, size, encryptedSize } = await encryptFileAt(input, output);
      console.log(`encrypted ${input} (${size} bytes) into ${output} (${encryptedSize} bytes), with a new key`);
      console.log(`  key    ${key}`);
      console.log(`  check  ${check}`);
      console.log('The key opens the file: send it only in an encrypted message, to whom you send the file.');
      console.log('(npm run cli -- send-file does all of what follows, and sends the key in the message itself.)');
      console.log('To send it to a contact by hand:');
      console.log(`  npm run cli -- upload-link <you> --to <contact> --size ${encryptedSize}`);
      console.log(`  curl -fT ${shellPath(output)} '<upload link>'`);
      console.log('  then, in a message to them (npm run cli -- chat <you> --to <contact>):');
      console.log(`    ${fileNote({ fileId: '<file id>', key, check })}`);
      console.log('They download it with download-link and curl, then:');
      console.log(`  npm run cli -- decrypt-file --key ${key} --check ${check} ${shellPath(output)}`);
    });
    return;
  }

  if (!values.key || !values.check) fail('decrypt-file needs the key and the check value: --key <key> --check <check>');
  if (!isFileKey(values.key)) fail('not a file key — copy the whole key: 43 letters, digits, - and _');
  if (!isFileCheck(values.check)) fail('not a check value — copy the whole value: 43 letters, digits, - and _');
  const output = values.out ?? decryptedPathFor(input);
  await fileCommand(async () => {
    const { size } = await decryptFileAt(input, output, { key: values.key!, check: values.check! });
    console.log(`decrypted ${input} into ${output} (${size} bytes): every piece, and the check value, verified`);
  });
}

async function main(): Promise<void> {
  const [command, name, ...rest] = process.argv.slice(2);
  if (command === 'encrypt-file' || command === 'decrypt-file') {
    await init();
    await fileCrypto(command, process.argv.slice(3));
    return;
  }
  if (!command || !name || !/^[A-Za-z0-9_-]+$/.test(name)) fail(USAGE);
  await init();

  if (command === 'init') {
    if (profiles.exists(name)) fail(`identity "${name}" already exists`);
    const identity = generateIdentity();
    profiles.create(name, identity);
    console.log(identity.deviceId);
    return;
  }

  if (command === 'id') {
    console.log(load(name).deviceId);
    return;
  }

  if (command === 'initials') {
    if (rest.length === 0) {
      console.log(initialsOf(name, load(name)));
      return;
    }
    const initials = rest.length === 1 ? parseInitials(rest[0]!) : undefined;
    if (!initials) fail(`initials are 1 to ${INITIALS_MAX_LENGTH} letters, A to Z — for example: cli initials ${name} AZ`);
    load(name); // a clear message if the identity does not exist
    profiles.setInitials(name, initials);
    console.log(`${name} is now ${initials}`);
    return;
  }

  if (command === 'invite') {
    if (rest.length !== 0) fail(USAGE);
    const profile = load(name);
    const initials = initialsOf(name, profile);
    const client = await connected(name, profile);
    const accepted = new Promise<Contact>((resolve) => client.onInvitee(resolve));
    client.onClose(() => fail('connection closed'));
    client.onForgedInvitee(() => {
      console.log('warning: the server reported someone accepting, with a key that was not sealed');
      console.log('  with this invitation: ignored, not added. The server may not be honest.');
    });
    const room = process.env[ROOM_VARIABLE];
    const { invitation, expiresIn } = await nearby(() => client.invite(initials, roomProximity(room)));
    // The room is not part of the command to copy: being in it is the point.
    console.log(`invitation from ${initials} in room ${room?.trim()}, valid ${expiresIn} s — in the same room, run:`);
    console.log(`  npm run cli -- accept <name> ${textInvitationCodec.encode(invitation)}`);
    const outcome = await Promise.race([
      accepted,
      new Promise<undefined>((resolve) => setTimeout(resolve, expiresIn * 1000)),
    ]);
    if (!outcome) fail('expired: nobody accepted it');
    console.log(`accepted by ${outcome.initials}, now in your contacts as ${outcome.label}  ${outcome.deviceId}`);
    process.exit(0);
  }

  if (command === 'accept') {
    const invitation = rest.length === 1 ? textInvitationCodec.decode(rest[0]!) : undefined;
    if (!invitation) fail(`not an invitation code — copy the whole code, starting with "tc1."`);
    const profile = load(name);
    const initials = initialsOf(name, profile);
    const client = await connected(name, profile);
    try {
      const proximity = roomProximity(process.env[ROOM_VARIABLE]);
      const inviter = await nearby(() => client.accept(invitation, initials, proximity));
      console.log(`you accepted ${inviter.initials}'s invitation, now in your contacts as ${inviter.label}  ${inviter.deviceId}`);
    } catch (error) {
      if (error instanceof ServerError && error.code === 'invitation_invalid') {
        fail(
          'that invitation cannot be used: you are not in the same room as them, ' +
            'or it expired, or it was already accepted',
        );
      }
      throw error;
    }
    await client.close();
    return;
  }

  if (command === 'contacts') {
    if (rest.length !== 0) fail(USAGE);
    // Like an app being opened: first drop whoever removed this person meanwhile (D21).
    let offline = false;
    try {
      await (await connected(name, load(name))).close();
    } catch {
      offline = true;
    }
    const profile = load(name);
    const contacts = profile.contacts ?? [];
    const count = `${contacts.length} contact${contacts.length === 1 ? '' : 's'}`;
    console.log(`${name} (${profile.initials ?? 'no initials'}) — ${count}`);
    if (contacts.length === 0) console.log(`  nobody yet: meet someone with ${ROOM_VARIABLE}=1 npm run cli -- invite ${name}`);
    for (const line of contactLines(contacts)) console.log(`  ${line}`);
    if (offline) console.log(`(server unreachable at ${serverUrl()}: contacts removed by the other side may still show)`);
    return;
  }

  if (command === 'remove') {
    if (rest.length !== 1) fail(USAGE);
    const profile = load(name);
    const contact = await new ContactList(profiles.contactBook(name)).find(rest[0]!);
    if (!contact) fail(`${name} has no contact called "${rest[0]}" — see: npm run cli -- contacts ${name}`);
    const client = await connected(name, profile);
    const removal = await client.removeContact(contact.deviceId);
    await client.close();
    console.log(`removed ${contact.alias ? `${contact.alias} (${contact.label})` : contact.label}: you are no longer contacts,`);
    console.log('on either side, and whatever was waiting between you is deleted');
    // The groups you shared (D28): you leave, unless you made them — then they are taken out.
    for (const line of removalLines(contact.alias ?? contact.label, removal)) console.log(line);
    return;
  }

  if (command === 'alias' || command === 'unalias') {
    const [who, ...words] = rest;
    if (!who || (command === 'alias' ? words.length === 0 : words.length !== 0)) fail(USAGE);
    load(name);
    const list = new ContactList(profiles.contactBook(name));
    const contact = await list.find(who);
    if (!contact) fail(`${name} has no contact called "${who}" — see: npm run cli -- contacts ${name}`);
    try {
      const updated = await list.setAlias(contact.deviceId, command === 'alias' ? words.join(' ') : undefined);
      console.log(
        updated.alias
          ? `${updated.label} is now shown as "${updated.alias}"`
          : `${updated.label} is shown as ${updated.label} again`,
      );
    } catch (error) {
      if (error instanceof AliasRefused) fail(error.message);
      throw error;
    }
    return;
  }

  if (command === 'upload-link') {
    let flags: { to?: string; size?: string };
    try {
      ({ values: flags } = parseArgs({
        args: rest,
        options: { to: { type: 'string' }, size: { type: 'string' } },
        strict: true,
      }));
    } catch {
      fail(USAGE);
    }
    if (!flags.to || !flags.size) fail(USAGE);
    const size = FileSizeSchema.safeParse(/^\d+$/.test(flags.size) ? Number(flags.size) : NaN);
    if (!size.success) fail('--size is the number of bytes of the encrypted file: a whole number, 1 or more, up to 5 GiB');
    const profile = load(name);
    // Only someone in this device's own list (D20).
    const contact = await new ContactList(profiles.contactBook(name)).find(flags.to);
    if (!contact) fail(`${name} has no contact called "${flags.to}" — see: npm run cli -- contacts ${name}`);
    const client = await connected(name, profile);
    try {
      const link = await client.uploadLink(contact.deviceId, size.data);
      console.log(
        `a file for ${contact.alias ?? contact.label}, exactly ${link.size} bytes — upload it within ${link.expiresIn} s:`,
      );
      // Quoted: the link has & in it, which the shell would take for itself.
      console.log(`  curl -fT ./file.enc '${link.url}'`);
      console.log(`file id ${link.fileId} — give it to them, to run on their side:`);
      console.log(`  npm run cli -- download-link <their name> ${link.fileId}`);
    } catch (error) {
      if (error instanceof NotAContact || (error instanceof ServerError && error.code === 'not_a_contact')) {
        fail('no link: they are not one of your contacts any more — meet and add each other again');
      }
      if (error instanceof ServerError && error.code === 'files_unavailable') fail('this server keeps no files');
      throw error;
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'download-link') {
    if (rest.length !== 1) fail(USAGE);
    const fileId = FileIdSchema.safeParse(rest[0]);
    if (!fileId.success) fail('not a file id — copy the whole id the sender was given: 43 letters, digits, - and _');
    const client = await connected(name, load(name));
    try {
      const link = await client.downloadLink(fileId.data);
      console.log(
        `a file from ${link.name}, ${link.size} bytes — download it within ${link.expiresIn} s` +
          ' (404 until they have uploaded it):',
      );
      console.log(`  curl -fo ./received.enc '${link.url}'`);
    } catch (error) {
      if (error instanceof ServerError && error.code === 'file_invalid') {
        fail(
          'no such file for you: the id is wrong, it was sent to someone else, you already have it, ' +
            'you asked for its link too many times (3 at most), ' +
            'it expired (a day at most), or its sender is no longer your contact',
        );
      }
      if (error instanceof NotAContact) fail('refused: that file is from someone not in your contacts');
      if (error instanceof ServerError && error.code === 'files_unavailable') fail('this server keeps no files');
      throw error;
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'send-file') {
    let flags: { to?: string[]; text?: string };
    let positionals: string[];
    try {
      ({ values: flags, positionals } = parseArgs({
        args: rest,
        options: { to: { type: 'string', multiple: true }, text: { type: 'string' } },
        strict: true,
        allowPositionals: true,
      }));
    } catch (error) {
      fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    }
    const [path] = positionals;
    if (!path || positionals.length !== 1 || !flags.to?.length) fail(USAGE);
    const profile = load(name);
    // Only people in this device's own list (D20).
    const list = new ContactList(profiles.contactBook(name));
    const receivers: Contact[] = [];
    for (const who of flags.to) {
      const contact = await list.find(who);
      if (!contact) fail(`${name} has no contact called "${who}" — see: npm run cli -- contacts ${name}`);
      if (!receivers.some((r) => r.deviceId === contact.deviceId)) receivers.push(contact);
    }
    const client = await connected(name, profile);
    try {
      const { attachment, encryptedSize } = await sendFile(
        client,
        receivers.map((r) => r.deviceId),
        path,
        flags.text,
      );
      const names = receivers.map((r) => r.alias ?? r.label).join(', ');
      console.log(`sent ${attachment.name} (${attachment.size} bytes) to ${names}:`);
      console.log(`  encrypted once, with a key of its own — ${encryptedSize} bytes — and uploaded once;`);
      console.log(`  its key in a message to ${receivers.length === 1 ? 'them' : 'each'}, which waits if they are offline.`);
      console.log(`  It stays on the server until ${receivers.length === 1 ? 'they have' : 'each has'} it, a day at most.`);
    } catch (error) {
      fail(`not sent: ${describeFileError(error)}`);
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'group-create') {
    let flags: { to?: string[] };
    try {
      ({ values: flags } = parseArgs({
        args: rest,
        options: { to: { type: 'string', multiple: true } },
        strict: true,
        allowPositionals: false,
      }));
    } catch (error) {
      fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    }
    if (!flags.to?.length) fail(USAGE);
    const profile = load(name);
    initialsOf(name, profile); // it is one of the names in the group's name
    // Only people in this device's own list (D20): a group is of people met in person.
    const list = new ContactList(profiles.contactBook(name));
    const invitees: Contact[] = [];
    for (const who of flags.to) {
      const contact = await list.find(who);
      if (!contact) fail(`${name} has no contact called "${who}" — see: npm run cli -- contacts ${name}`);
      if (!invitees.some((c) => c.deviceId === contact.deviceId)) invitees.push(contact);
    }
    const client = await connected(name, profile);
    try {
      const proposal = await client.createGroup(invitees.map((c) => c.deviceId));
      for (const line of proposedLines(proposal)) console.log(line);
    } catch (error) {
      if (error instanceof GroupRefused) fail(`no group: ${error.message}`);
      if (error instanceof NotAContact) fail('no group: someone is not one of your contacts');
      throw error;
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'groups' || command === 'invitations') {
    if (rest.length !== 0) fail(USAGE);
    const profile = load(name);
    const client = clientFor(name, profile);
    listenToGroups(client);
    // Invitations waiting come here too, as in a chat: printed, and kept until answered.
    client.onGroupInvite((invitation) => {
      for (const line of groupInviteLines(invitation, name)) console.log(line);
    });
    await client.connect();
    warnIfRefused(await client.syncContacts());
    // What was waiting comes in answer to `fetch`, which says when it starts but not when it
    // is over, and frames are handled independently on the server (D15): give it a moment.
    await new Promise((resolve) => setTimeout(resolve, WAITING_ANSWERS_MS));
    await client.settleGroups(); // how a group ended, for those not yet told
    if (command === 'groups') {
      const groups = await client.groups();
      const established = await client.establishedGroups();
      await client.close();
      console.log(groupsHeading(name, profile.initials, groups.length));
      if (groups.length === 0) console.log(`  none: npm run cli -- group-create ${name} --to <contact> --to <contact>`);
      for (const line of groupListLines(groups)) console.log(`  ${line}`);
      console.log(`${name} is in ${established.length} group${established.length === 1 ? '' : 's'}`);
      for (const line of establishedLines(established)) console.log(`  ${line}`);
      return;
    }
    const held = await client.invitations();
    await client.close();
    console.log(`${name} (${profile.initials ?? 'no initials'}) — ${held.length} group invitation${held.length === 1 ? '' : 's'}`);
    if (held.length === 0) console.log('  none: someone you have met proposes a group, and invites you to it');
    for (const line of invitationLines(held, name)) console.log(`  ${line}`);
    return;
  }

  if (command === 'join' || command === 'decline') {
    if (rest.length !== 1) fail(USAGE);
    const profile = load(name);
    const client = clientFor(name, profile);
    // What is waiting on the server comes first, and is kept, as in a chat: the invitation
    // may not have been opened yet.
    client.onGroupInvite((invitation) => {
      for (const line of groupInviteLines(invitation, name)) console.log(line);
    });
    await client.connect();
    warnIfRefused(await client.syncContacts());
    await new Promise((resolve) => setTimeout(resolve, WAITING_ANSWERS_MS));
    try {
      const held = await client.invitations();
      const ref = rest[0]!;
      const matches = ref.length >= 4 ? held.filter((i) => i.groupId.startsWith(ref)) : [];
      if (matches.length === 0) fail(`${name} holds no invitation starting ${JSON.stringify(ref)} (4 letters at least) — see: npm run cli -- invitations ${name}`);
      if (matches.length > 1) fail(`${JSON.stringify(ref)} is the start of ${matches.length} invitations: give more of the id`);
      const invitation = matches[0]!;
      const done = await (command === 'join' ? client.join : client.decline).call(client, invitation.creator.deviceId, invitation.groupId);
      if (command === 'join') {
        console.log(`you joined the group "${done.name}"`);
        console.log(`  ${invitation.creator.name} is told. It is created when everyone has joined, and ${invitation.creator.name} tells you;`);
        console.log(`  see: npm run cli -- invitations ${name}, or groups`);
      } else {
        console.log(`you declined the group "${done.name}"`);
        console.log(`  ${invitation.creator.name} is told: the group cannot be created, and those who joined are told so`);
      }
    } catch (error) {
      if (error instanceof GroupRefused) fail(`not ${command === 'join' ? 'joined' : 'declined'}: ${error.message}`);
      if (error instanceof NotAContact) fail('not answered: its creator is not one of your contacts any more');
      throw error;
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'group-send-file') {
    let flags: { text?: string };
    let positionals: string[];
    try {
      ({ values: flags, positionals } = parseArgs({
        args: rest,
        options: { text: { type: 'string' } },
        strict: true,
        allowPositionals: true,
      }));
    } catch (error) {
      fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    }
    if (positionals.length !== 2) fail(USAGE);
    const [who, path] = positionals as [string, string];
    const profile = load(name);
    const client = await connected(name, profile);
    try {
      const found = matchGroup(await client.establishedGroups(), who);
      if ('error' in found) fail(`${found.error} — see: npm run cli -- groups ${name}`);
      const { attachment, encryptedSize, receipt } = await sendFileToGroup(client, found.group.ref, path, flags.text ?? '');
      for (const line of groupFileSentLines({ name: attachment.name ?? 'a file', size: attachment.size }, encryptedSize, receipt)) console.log(line);
    } catch (error) {
      if (error instanceof GroupRefused) fail(`not sent: ${error.message}`);
      fail(`not sent: ${describeFileError(error)}`);
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'group-nickname') {
    if (rest.length < 1 || rest.length > 2) fail(USAGE);
    const profile = load(name);
    // Not connected: a nickname is this device's own, and nothing leaves it (D29).
    const client = clientFor(name, profile);
    const groups = await client.establishedGroups();
    const found = matchGroup(groups, rest[0]!);
    if ('error' in found) fail(`${found.error} — see: npm run cli -- groups ${name}`);
    try {
      const view = await client.setGroupNickname(found.group.ref, rest[1]);
      if (view.nickname) console.log(`"${view.membersName}" is called "${view.nickname}" here — on this device only; nobody else is told`);
      else console.log(`"${view.membersName}" has no nickname any more`);
    } catch (error) {
      if (error instanceof GroupNicknameRefused) fail(`not changed: ${error.message}`);
      throw error;
    }
    return;
  }

  if (command === 'group-send' || command === 'group-leave' || command === 'group-delete') {
    if (rest.length < 1 || (command === 'group-send' ? rest.length < 2 : rest.length !== 1)) fail(USAGE);
    const profile = load(name);
    const client = await connected(name, profile);
    try {
      const found = matchGroup(await client.establishedGroups(), rest[0]!);
      if ('error' in found) fail(`${found.error} — see: npm run cli -- groups ${name}`);
      const ref = found.group.ref;
      if (command === 'group-send') {
        const receipt = await client.sendToGroup(ref, rest.slice(1).join(' '));
        for (const line of groupSentLines(receipt)) console.log(line);
      } else if (command === 'group-leave') {
        const view = await client.leaveGroup(ref);
        console.log(`you left the group "${view.name}"; the others are told, and take you out of it`);
      } else {
        const view = await client.deleteGroup(ref);
        console.log(`you deleted the group "${view.name}"; the others are told, and are out of it`);
        console.log('  messages still waiting for them reach them all the same. To have it again, make a new one: group-create');
      }
    } catch (error) {
      if (error instanceof GroupRefused) fail(`not done: ${error.message}`);
      throw error;
    } finally {
      await client.close();
    }
    return;
  }

  if (command === 'chat') {
    let flags: { to?: string; group?: string; 'with-receipt'?: boolean };
    try {
      ({ values: flags } = parseArgs({
        args: rest,
        options: { to: { type: 'string' }, group: { type: 'string' }, 'with-receipt': { type: 'boolean' } },
        strict: true,
        allowPositionals: false,
      }));
    } catch (error) {
      fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    }
    if ((flags.to === undefined) === (flags.group === undefined)) fail(USAGE);
    const withReceipt = flags['with-receipt'] === true;
    const identity = load(name);
    const client = clientFor(name, identity);
    // Who the lines typed go to (D29): a contact, or a group — chosen here, and changed with
    // "> to", as the phone's dropdown does. A contact is a name from the contact list, or a
    // device id — which need not be a contact, but then nothing will be sent.
    type Destination = { kind: 'contact'; deviceId: DeviceId } | { kind: 'group'; ref: GroupRef; name: string };
    const contactList = new ContactList(profiles.contactBook(name));
    const destinationOf = async (who: string): Promise<Destination | undefined> => {
      const group = matchGroup(await client.establishedGroups(), who);
      if ('group' in group && (await contactList.find(who)) === undefined) return { kind: 'group', ref: group.group.ref, name: group.group.name };
      const found = await contactList.find(who);
      const id = DeviceIdSchema.safeParse(found?.deviceId ?? who);
      return id.success ? { kind: 'contact', deviceId: id.data } : undefined;
    };
    let destination: Destination;
    if (flags.group !== undefined) {
      const found = matchGroup(await client.establishedGroups(), flags.group);
      if ('error' in found) fail(`${found.error} — see: npm run cli -- groups ${name}`);
      destination = { kind: 'group', ref: found.group.ref, name: found.group.name };
    } else {
      const to = DeviceIdSchema.safeParse((await contactList.find(flags.to!))?.deviceId ?? flags.to);
      if (!to.success) fail(`${name} has no contact called "${flags.to}" — see: npm run cli -- contacts ${name}`);
      destination = { kind: 'contact', deviceId: to.data };
    }
    // A file comes with its message and is fetched at once, as a message is shown at once:
    // downloaded, verified, decrypted, kept — then the backend is told (D24).
    const receiving = new Set<Promise<void>>();
    // Each message is acknowledged as it arrives (D9). That it was seen — or, for a file,
    // downloaded — is the person's to say (D26): with `> seen`, or, with --with-receipt,
    // by itself as things are printed and saved. And receipts for what this person sent —
    // from this chat, or older ones waiting on the server — are printed.
    const receipts = new ChatReceipts(client, (line) => console.log(line), { automatic: withReceipt });
    client.onMessage((m) => {
      console.log(incomingLine(m));
      receipts.printed(m);
      if (!m.file) return;
      const done: Promise<void> = receiveFile(client, m, receivedDir(name))
        .then(({ path }) => {
          console.log(savedLine(relative(process.cwd(), path)));
          receipts.saved(m);
        })
        .catch((error: unknown) => console.log(`  not saved: ${describeFileError(error)}`))
        .finally(() => receiving.delete(done));
      receiving.add(done);
    });
    // A group invitation (D28) is printed, and said to be joinable only if this person has
    // met everyone in it; if not, their device tells the creator by itself. Joining is not
    // built yet. And a group this person proposed, which someone cannot join, is said.
    client.onGroupInvite((invitation) => {
      for (const line of groupInviteLines(invitation, name)) console.log(line);
      receipts.invitationPrinted({ from: invitation.creator.deviceId, id: invitation.messageId });
    });
    listenToGroups(client);
    let quitting = false;
    client.onClose(() => {
      if (!quitting) fail('connection closed');
    });
    await client.connect();
    warnIfRefused(await client.syncContacts());
    client.settleGroups().catch(() => {}); // how a group ended, for those not yet told
    const describeDestination = async (d: Destination): Promise<string> => {
      if (d.kind === 'group') return `writing to the group "${d.name}" — each member gets a message of their own`;
      const contact = await profiles.contactBook(name).get(d.deviceId);
      return contact
        ? `writing to ${contact.alias ?? contact.label}  ${d.deviceId}`
        : `${d.deviceId} is not one of your contacts: nothing you type will be sent`;
    };
    console.log(`you are    ${identity.initials ?? '?'}  ${identity.deviceId}`);
    console.log(await describeDestination(destination));
    console.log(
      withReceipt
        ? 'receipts: what is printed here is said to be read, files saved downloaded, and group invitations seen, as they come'
        : `receipts: type "${SEEN_COMMAND}" to tell them you have seen what is printed, have the files saved, and seen the group invitations`,
    );
    console.log('connected — type a message and press enter (ctrl-d to quit)');
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
      const parsed = parseLine(line);
      if (parsed.kind === 'skip') continue;
      if (parsed.kind === 'to') {
        const chosen = await destinationOf(parsed.who);
        if (!chosen) console.log(`> no contact or group called "${parsed.who}": still ${(await describeDestination(destination))}`);
        else {
          destination = chosen;
          console.log(`> ${await describeDestination(destination)}`);
        }
        continue;
      }
      if (parsed.kind === 'seen') {
        // Over the websocket, like "> delete": a receipt to each sender, now (D26).
        console.log(seenLine(await receipts.seen()));
        continue;
      }
      if (parsed.kind === 'delete') {
        if (destination.kind === 'group') {
          console.log(`> ${DELETE_COMMAND} takes back what you sent one person: choose them first, with "${TO_COMMAND} <contact>"`);
          continue;
        }
        // The backend does not say what it deleted: that would say what was delivered.
        client.unsend(destination.deviceId);
        console.log(DELETED_LINE);
        continue;
      }
      try {
        if (parsed.kind === 'file') {
          const where = destination;
          if (where.kind === 'group') {
            // One key for all, one upload: each member is sent the key in a message of its own (D29).
            const { attachment, encryptedSize, receipt } = await sendFileToGroup(client, where.ref, parsed.path);
            for (const { messageId } of receipt.sent) receipts.sent(messageId, { file: attachment.name ?? 'a file' });
            for (const line of groupFileSentLines({ name: attachment.name ?? 'a file', size: attachment.size }, encryptedSize, receipt)) {
              console.log(line.replace(/^(sent)/, '> $1'));
            }
            continue;
          }
          const { attachment, encryptedSize, messageIds } = await sendFile(client, [where.deviceId], parsed.path);
          for (const id of messageIds) receipts.sent(id, { file: attachment.name ?? 'a file' });
          console.log(`> sent ${attachment.name}: ${attachment.size} bytes, ${encryptedSize} encrypted`);
          continue;
        }
        if (destination.kind === 'group') {
          const receipt = await client.sendToGroup(destination.ref, parsed.text);
          for (const { messageId } of receipt.sent) receipts.sent(messageId, { text: parsed.text });
          for (const line of groupSentLines(receipt)) console.log(line);
          continue;
        }
        const { messageId } = await client.send(destination.deviceId, parsed.text);
        receipts.sent(messageId, { text: parsed.text });
        console.log('> sent');
      } catch (error) {
        if (error instanceof GroupRefused) {
          console.log(`> not sent: ${error.message}`);
          continue;
        }
        if (error instanceof FileCommandError || (error instanceof ServerError && error.code === 'files_unavailable')) {
          console.log(`> not sent: ${describeFileError(error)}`);
          continue;
        }
        const notAContact =
          error instanceof NotAContact || (error instanceof ServerError && error.code === 'not_a_contact');
        if (!notAContact) throw error;
        console.log('> not sent: they are not one of your contacts — meet and add each other first');
        console.log(`  (${ROOM_VARIABLE}=1 npm run cli -- invite ${name}, then accept on their side)`);
      }
    }
    // Files still on their way in are finished before leaving; then receipts are sent.
    await Promise.allSettled([...receiving]);
    await receipts.flush();
    quitting = true;
    await client.close();
    return;
  }

  fail(USAGE);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
