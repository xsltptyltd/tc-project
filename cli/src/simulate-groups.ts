// `npm run simulate-groups`: ten people, met in person through the real exchange, propose
// groups to each other through the real backend — each in a chat that works as `cli chat`
// does, each proposal made as `cli group-create` makes it, each look at the groups as
// `cli groups` has it (design/DECISIONS.md D28). The basics first, then the awkward cases
// on purpose, one scene after another, each step printed and each outcome checked:
//
//   1. people who all know each other · 2. "> seen" · 3. the happy path, to the end: all
//   join, the group is created · 4. one declines · 5. two who have not met · 6. only the
//   people concerned speak · 7. what a group cannot be · 8. nicknames, and two with the same
//   initials · 9. an invitee offline, who joins when back · 10. the creator away when the
//   answers come · 11. the creator away when the last one joins · 12. an invitee closing the
//   moment it has the invitation · 13. the app closed before answering · 14. read and seen
//   are two receipts · 15. the server has lost a contact · 16. the devices decide, not the
//   server · 17. answers and results nobody should believe, and a lie nothing can check ·
//   18. an invitation that does not list you, and one asked to last · 19. what a person
//   cannot answer · 20. a proposal from yesterday · 21. a contact removed mid-proposal ·
//   22. a contact removed in a group that exists: the one who removes leaves, unless they
//   made it · 23. after it is created: the check that it is one group, speaking in it, a
//   nickname, leaving, and the creator deleting it, with a message still on its way · 24. a
//   creator who tells two members different lists · 25. a file shared with a group: one key for
//   all, one upload, a grant for each, and the file gone after the last · 26. what is left for
//   you to open
//
// It ends with every group its creator proposed, with what it should be and what it is —
// any difference is a PROBLEM, and the run fails — and leaves a world to look at, as any
// of the ten, from .tc/ (keys, contacts, what was sent, the groups proposed):
//
//   npm run cli -- groups alice
//   npm run cli -- chat bob --to AZ          then type "> seen"
//
// To make it grow with the feature: a scene is one entry of SCENES. Add the next
// feature's scenes at the end of the list, and its lines to the final table.
//
// The story is fixed: no seed. The server needs to be running (npm run dev:server), and
// keeps everything in memory: restart it, and the invitations waiting in the last scene,
// and the contacts, are gone — run this again.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthToken, encryptFor, groupMemberTag, newGroupId } from 'tc-crypto';
import {
  ContactList,
  GroupRefused,
  NotAContact,
  type ContactRemoval,
  type GroupChange,
  type GroupInvitation,
  type GroupProposal,
  type GroupSendReceipt,
  type GroupStatus,
  type GroupStatusEvent,
  type InvitationView,
  type TcClient,
} from 'tc-client';
import type { DeviceId, FileAttachment, GroupId, GroupRef, Payload } from 'tc-protocol';
import { ChatReceipts } from './chat-receipts';
import {
  establishedLines,
  groupChangeLine,
  groupInviteLines,
  groupFileSentLines,
  groupListLines,
  groupResultLine,
  groupSentLines,
  groupsHeading,
  groupStatusLine,
  incomingLine,
  invitationLines,
  proposedLines,
  removalLines,
  savedLine,
  shortId,
  SEEN_COMMAND,
  seenLine,
} from './commands';
import { receiveFile, sendFileToGroup } from './file-transfer';
import type { Profiles } from './profile';
import { Crowd, makeProfiles, prepare, runAsCommand, simulationOptions, type Person } from './simulation';

const PEOPLE: Person[] = [
  { name: 'alice', initials: 'AZ' },
  { name: 'bob', initials: 'BB' },
  { name: 'beth', initials: 'BB' }, // the same initials as bob: BB, then BB2, in alice's list
  { name: 'carol', initials: 'CD' },
  { name: 'dave', initials: 'DE' },
  { name: 'erin', initials: 'EF' },
  { name: 'frank', initials: 'FG' },
  { name: 'gina', initials: 'GH' },
  { name: 'hugo', initials: 'HJ' },
  { name: 'ivan', initials: 'IJ' }, // never online: only there to be a contact the server has lost
];

/**
 * Who has met whom, in this order — which is the order of their lists, and so of labels.
 *   alice, bob, beth, carol and dave all know each other: the clique for groups that work;
 *   erin knows alice and bob; frank only alice; gina alice and carol; hugo bob and carol
 *   and not alice; ivan nobody.
 */
const MEETINGS: Array<[string, string]> = [
  ['alice', 'bob'], ['alice', 'beth'], ['alice', 'carol'], ['alice', 'dave'],
  ['bob', 'beth'], ['bob', 'carol'], ['bob', 'dave'], ['beth', 'carol'], ['beth', 'dave'], ['carol', 'dave'],
  ['alice', 'erin'], ['bob', 'erin'], ['alice', 'frank'], ['alice', 'gina'], ['carol', 'gina'],
  ['hugo', 'bob'], ['hugo', 'carol'],
];
const ROOM = 'library';
/** How long what is on its way is waited for before it is given up. */
const WAIT_MS = 8000;
/** How long nothing is waited for: what must not happen is given this long to. */
const QUIET_MS = 400;
/** As long as a closed chat needs to be gone for the server too (see simulate-receipts). */
const GONE_MS = 250;

/** What became of a group its creator proposed, to check at the end. Names are the run's own. */
export interface ProposalNote {
  scene: number;
  /** what a later scene calls it by */
  tag?: string;
  creator: string;
  id: GroupId;
  /** the name on its creator's screen when it was proposed */
  name: string;
  state: GroupStatus['state'];
  invited: string[];
  cannotJoin: string[];
  declined: string[];
  unsent: string[];
  joined: string[];
  seen: string[];
  /** for a group that was created: those who have left it or were taken out since, and so no longer have it */
  gone?: string[];
}

export interface Check {
  scene: number;
  what: string;
  ok: boolean;
}

export interface GroupsResult {
  people: Person[];
  checks: Check[];
  notes: ProposalNote[];
  problems: string[];
}

type Log = (line: string) => void;

/** What a chat was told, kept across the chat being closed and opened again. */
interface Heard {
  invitations: GroupInvitation[];
  statuses: Array<{ status: GroupStatus; from: string; what: GroupStatusEvent }>;
  /** how groups this person was invited to ended */
  results: Array<{ invitation: InvitationView; result: 'created' | 'cancelled' }>;
  /** how the people in a group this person is in changed */
  changes: GroupChange[];
  /** the members' check of a group at its creation (D29): `verified` or `mismatch` */
  checks: GroupChange[];
  /** the files that came, as `cli chat` saves them: what the message said, and where the file was kept */
  files: Array<{ id: string; from: string; file: FileAttachment; group?: { ref: string; name?: string }; path?: string; problem?: string }>;
  lines: string[];
}

/** One person's chat, as `cli chat` has it: what it prints, and `> seen`. */
class Chat {
  open = false;
  client!: TcClient;
  receipts!: ChatReceipts;

  constructor(
    private readonly sim: Simulation,
    readonly person: Person,
  ) {}

  say(line: string): void {
    this.sim.heard(this.person.name).lines.push(line);
    this.sim.step(`[${this.person.name}] ${line}`);
  }

  async connect(): Promise<void> {
    const { crowd } = this.sim;
    const heard = this.sim.heard(this.person.name);
    this.client = await crowd.connect(this.person, (client) => {
      this.receipts = new ChatReceipts(client, (line) => this.say(line));
      client.onMessage((m) => {
        this.say(incomingLine(m));
        this.receipts.printed(m);
        if (!m.file) return;
        // A file comes with its message and is fetched at once, as `cli chat` does: downloaded, verified,
        // decrypted, kept — and the backend told (D24).
        const entry: Heard['files'][number] = { id: m.id, from: this.sim.nameOfDevice(m.from), file: m.file, ...(m.group && { group: m.group }) };
        heard.files.push(entry);
        receiveFile(client, m, this.sim.receivedDir(this.person.name))
          .then(({ path }) => {
            entry.path = path;
            this.say(savedLine(`received/${this.person.name}/${path.split('/').at(-1)}`));
            this.receipts.saved(m);
          })
          .catch((error: unknown) => {
            entry.problem = error instanceof Error ? error.message : String(error);
            this.say(`  not saved: ${entry.problem}`);
          });
      });
      client.onGroupInvite((invitation) => {
        heard.invitations.push(invitation);
        for (const line of groupInviteLines(invitation, this.person.name)) this.say(line);
        this.receipts.invitationPrinted({ from: invitation.creator.deviceId, id: invitation.messageId });
      });
      client.onGroupStatus((status, from, what) => {
        heard.statuses.push({ status, from: this.sim.nameOfDevice(from.deviceId), what });
        this.say(groupStatusLine(status, from, what));
      });
      client.onGroupResult((invitation, result) => {
        heard.results.push({ invitation, result });
        this.say(groupResultLine(invitation, result));
      });
      client.onGroupChange((change) => {
        (change.kind === 'verified' || change.kind === 'mismatch' ? heard.checks : heard.changes).push(change);
        const line = groupChangeLine(change);
        if (line) this.say(line);
      });
    });
    await this.client.syncContacts(); // as `cli chat` does (D21)
    this.client.settleGroups().catch(() => {}); // and how a group ended, for those not yet told
    this.open = true;
  }

  /** `> seen`: what was printed is said to be seen, to each who sent it. */
  async seen(): Promise<{ messages: number; files: number; invitations: number }> {
    this.say(SEEN_COMMAND);
    const told = await this.receipts.seen();
    this.say(seenLine(told));
    return told;
  }

  /** A line typed: a message to `to`. */
  async write(to: string, text: string): Promise<void> {
    this.say(text);
    const { messageId } = await this.client.send(this.sim.idOf(to), text);
    this.receipts.sent(messageId, { text });
    this.say('> sent');
  }

  /** A line typed with a group chosen (D29): one message to each member, each saying which group. */
  async writeGroup(ref: GroupRef, text: string): Promise<GroupSendReceipt> {
    this.say(text);
    const receipt = await this.client.sendToGroup(ref, text);
    for (const { messageId } of receipt.sent) this.receipts.sent(messageId, { text });
    for (const line of groupSentLines(receipt)) this.say(line);
    return receipt;
  }

  /** `> file <path>` with a group chosen: one key for all, one upload, and the key in a message to each (D29). */
  async writeGroupFile(ref: GroupRef, path: string, text = '') {
    this.say(`> file ${path.split('/').at(-1)}`);
    const sent = await sendFileToGroup(this.client, ref, path, text);
    for (const { messageId } of sent.receipt.sent) this.receipts.sent(messageId, { file: sent.attachment.name ?? 'a file' });
    const lines = groupFileSentLines({ name: sent.attachment.name ?? 'a file', size: sent.attachment.size }, sent.encryptedSize, sent.receipt);
    for (const line of lines) this.say(line.replace(/^sent/, '> sent'));
    return sent;
  }

  /** ctrl-d: what was said to be seen goes first, as `cli chat` does. */
  async close(): Promise<void> {
    await this.receipts.flush();
    await this.client.close();
    this.open = false;
    this.say('(closes the chat)');
    await sleep(GONE_MS);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The run: its people, their chats, what it prints, and every check. */
class Simulation {
  readonly checks: Check[] = [];
  readonly notes: ProposalNote[] = [];
  readonly problems: string[] = [];
  scene = 0;
  private explained = false;
  private readonly chats = new Map<string, Chat>();
  private readonly hearings = new Map<string, Heard>();
  /** Where the files the chats receive are kept, and the ones they send are made: gone when the run is. */
  readonly work = mkdtempSync(join(tmpdir(), 'tc-simulation-groups-'));

  /** `.tc/received/<name>/`, as `cli chat` has it. */
  receivedDir(name: string): string {
    const dir = join(this.work, 'received', name);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A file of `bytes` to send, by the name given: written here, for `writeGroupFile`. */
  makeFile(name: string, bytes: Uint8Array): string {
    const path = join(this.work, name);
    writeFileSync(path, bytes);
    return path;
  }

  constructor(
    readonly crowd: Crowd,
    readonly log: Log,
  ) {}

  get profiles(): Profiles {
    return this.crowd.profiles;
  }

  person(name: string): Person {
    return this.crowd.byName(name);
  }

  idOf(name: string): DeviceId {
    return this.crowd.idOf(this.person(name));
  }

  /** Whose device `id` is. */
  nameOfDevice(id: string): string {
    return this.crowd.people.find((p) => this.crowd.idOf(p) === id)?.name ?? id;
  }

  heard(name: string): Heard {
    let heard = this.hearings.get(name);
    if (!heard) this.hearings.set(name, (heard = { invitations: [], statuses: [], results: [], changes: [], checks: [], files: [], lines: [] }));
    return heard;
  }

  step(line: string): void {
    this.log(`  ${line}`);
  }

  /** `name`'s chat, open. */
  chat(name: string): Chat {
    const chat = this.chats.get(name);
    if (!chat?.open) throw new Error(`${name}'s chat is not open`);
    return chat;
  }

  isOpen(name: string): boolean {
    return this.chats.get(name)?.open ?? false;
  }

  /** `npm run cli -- chat <name> …`: opens it, and with it what waited on the server. */
  async openChat(name: string): Promise<Chat> {
    const chat = new Chat(this, this.person(name));
    this.chats.set(name, chat);
    await chat.connect();
    return chat;
  }

  async closeChat(name: string): Promise<void> {
    await this.chat(name).close();
  }

  /** What `name` calls `other` in their own list. */
  nameIn(name: string, other: string): Promise<string> {
    return this.crowd.nameIn(this.person(name), this.person(other));
  }

  /** A check: printed, and a PROBLEM if it is not what it should be. */
  check(what: string, actual: unknown, expected: unknown): boolean {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    this.checks.push({ scene: this.scene, what, ok });
    if (ok) {
      this.log(`    ✓ ${what}`);
    } else {
      const problem = `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
      this.problems.push(`scene ${this.scene}: ${problem}`);
      this.log(`    PROBLEM ${problem}`);
    }
    return ok;
  }

  /** Waits until `condition` holds, for WAIT_MS: what is on its way has come. */
  async until(what: string, condition: () => boolean): Promise<boolean> {
    const stop = Date.now() + WAIT_MS;
    while (!condition()) {
      if (Date.now() > stop) {
        this.problems.push(`scene ${this.scene}: gave up waiting for ${what}`);
        this.log(`    PROBLEM gave up waiting for ${what}`);
        return false;
      }
      await sleep(20);
    }
    return true;
  }

  /** Waits for the next invitation `name` is shown, since `before`. */
  async invitationSince(name: string, before: number): Promise<GroupInvitation | undefined> {
    const heard = this.heard(name);
    return (await this.until(`${name} to be shown an invitation`, () => heard.invitations.length > before))
      ? heard.invitations[before]
      : undefined;
  }

  /** A moment for whatever should not happen to have happened. */
  async quiet(): Promise<void> {
    await sleep(QUIET_MS);
  }

  /**
   * `npm run cli -- group-create <creator> --to … --to …`: a command of its own, beside the
   * chat that may be open — it finds each person in the creator's own list, connects, makes
   * its contacts match the server's (D21), proposes, and closes. Someone not in the list is
   * refused as the command refuses it, before connecting. `between` runs after that sync and
   * before the proposal: when something happens to the server in that moment. `handMade`
   * skips the list and hands the client the device ids: what a client that is not the CLI
   * could ask, to see what the library itself refuses.
   */
  async propose(
    creator: string,
    to: string[],
    { between, handMade = false }: { between?: (client: TcClient) => Promise<void>; handMade?: boolean } = {},
  ): Promise<{ proposal?: GroupProposal; error?: string }> {
    const person = this.person(creator);
    // The command asks each person once, however often they are named.
    if (!handMade) to = to.filter((name, at) => to.indexOf(name) === at);
    const names = await Promise.all(to.map((name) => this.nameIn(creator, name)));
    const args = names.map((name, at) => `--to ${name === '(not a contact)' ? this.person(to[at]!).initials : name}`);
    this.step(`[${creator}] ${handMade ? '(a client of its own, not the CLI) createGroup' : `$ npm run cli -- group-create ${creator}`} ${args.join(' ')}`);
    const missing = names.findIndex((name) => name === '(not a contact)');
    if (!handMade && missing !== -1) {
      this.step(`[${creator}] ${creator} has no contact called "${this.person(to[missing]!).initials}" — see: npm run cli -- contacts ${creator}`);
      return { error: 'no contact called' };
    }
    const client = this.crowd.newClient(person);
    await client.connect();
    try {
      await client.syncContacts();
      await between?.(client);
      const proposal = await client.createGroup(to.map((name) => this.idOf(name)));
      // The explanation under it is the same every time: said once, for the first.
      for (const line of proposedLines(proposal, { explain: !this.explained })) this.step(`[${creator}] ${line}`);
      this.explained = true;
      return { proposal };
    } catch (error) {
      if (error instanceof GroupRefused) {
        this.step(`[${creator}] no group: ${error.message}`);
        return { error: error.message };
      }
      if (error instanceof NotAContact) {
        this.step(`[${creator}] no group: someone is not one of your contacts`);
        return { error: 'not a contact' };
      }
      throw error;
    } finally {
      await client.close();
    }
  }

  /** Proposes, and notes what is expected of the group, for the table at the end. */
  async proposeNoted(
    creator: string,
    to: string[],
    expect: Partial<Pick<ProposalNote, 'state' | 'cannotJoin' | 'declined' | 'unsent' | 'joined' | 'seen' | 'invited' | 'tag' | 'gone'>> = {},
  ): Promise<GroupProposal> {
    const { proposal } = await this.propose(creator, to);
    if (!proposal) throw new Error('the group should have been proposed');
    this.notes.push({
      scene: this.scene,
      ...(expect.tag && { tag: expect.tag }),
      creator,
      id: proposal.groupId,
      name: proposal.name,
      state: expect.state ?? 'pending',
      invited: expect.invited ?? [...to],
      cannotJoin: expect.cannotJoin ?? [],
      declined: expect.declined ?? [],
      unsent: expect.unsent ?? [],
      joined: expect.joined ?? [],
      seen: expect.seen ?? [],
      ...(expect.gone && { gone: expect.gone }),
    });
    return proposal;
  }

  note(id: GroupId): ProposalNote {
    const note = this.notes.find((n) => n.id === id);
    if (!note) throw new Error('no such proposal');
    return note;
  }

  /** `npm run cli -- groups <name>`, as the open chat's client has it. */
  async groups(name: string): Promise<GroupStatus[]> {
    const groups = await this.chat(name).client.groups();
    const established = await this.chat(name).client.establishedGroups();
    this.step(`[${name}] $ npm run cli -- groups ${name}`);
    this.step(`[${name}] ${groupsHeading(name, this.person(name).initials, groups.length)}`);
    for (const line of groupListLines(groups)) this.step(`[${name}]   ${line}`);
    this.step(`[${name}] ${name} is in ${established.length} group${established.length === 1 ? '' : 's'}`);
    for (const line of establishedLines(established)) this.step(`[${name}]   ${line}`);
    return groups;
  }

  /**
   * `npm run cli -- join|decline <name> <id>`: a command of its own — it connects, finds the
   * invitation among those the device holds by the start of its id, answers, and closes.
   * Resolves what the command prints: the error if it is refused.
   */
  async answer(name: string, how: 'join' | 'decline', id: GroupId): Promise<{ error?: string }> {
    const person = this.person(name);
    this.step(`[${name}] $ npm run cli -- ${how} ${name} ${shortId(id)}`);
    const client = this.crowd.newClient(person);
    await client.connect();
    try {
      await client.syncContacts();
      const held = (await client.invitations()).find((i) => i.groupId === id);
      if (!held) {
        this.step(`[${name}] ${name} holds no invitation starting "${shortId(id)}"`);
        return { error: 'no invitation' };
      }
      const done = await (how === 'join' ? client.join : client.decline).call(client, held.creator.deviceId, held.groupId);
      this.step(`[${name}] ${how === 'join' ? 'you joined' : 'you declined'} the group "${done.name}"`);
      return {};
    } catch (error) {
      if (error instanceof GroupRefused) {
        this.step(`[${name}] not ${how === 'join' ? 'joined' : 'declined'}: ${error.message}`);
        return { error: error.message };
      }
      if (error instanceof NotAContact) {
        this.step(`[${name}] not answered: its creator is not one of your contacts any more`);
        return { error: 'not a contact' };
      }
      throw error;
    } finally {
      await client.close();
    }
  }

  /** `npm run cli -- invitations <name>`, read from the device's own books. */
  async invitations(name: string): Promise<InvitationView[]> {
    const held = await this.crowd.newClient(this.person(name)).invitations();
    this.step(`[${name}] $ npm run cli -- invitations ${name}`);
    this.step(`[${name}] ${name} (${this.person(name).initials}) — ${held.length} group invitation${held.length === 1 ? '' : 's'}`);
    for (const line of invitationLines(held, name)) this.step(`[${name}]   ${line}`);
    return held;
  }

  /** The groups `name` is in, as device ids: everyone in it, itself too, sorted. From the device's own books. */
  async rosterOf(name: string, id: GroupId): Promise<string[] | undefined> {
    const group = (await this.crowd.newClient(this.person(name)).establishedGroups()).find((g) => g.id === id);
    return group && [this.idOf(name), ...group.members.map((m) => m.deviceId)].sort();
  }

  /**
   * `npm run cli -- remove <name> <other>`: a command of its own. The groups they share: it leaves
   * them — unless it made them, and then `other` is taken out.
   */
  async remove(name: string, other: string): Promise<ContactRemoval> {
    const contact = await this.nameIn(name, other);
    this.step(`[${name}] $ npm run cli -- remove ${name} ${contact}`);
    const client = this.crowd.newClient(this.person(name));
    await client.connect();
    try {
      await client.syncContacts();
      const removal = await client.removeContact(this.idOf(other));
      for (const line of removalLines(contact, removal)) this.step(`[${name}] ${line}`);
      return removal;
    } finally {
      await client.close();
    }
  }

  /**
   * `other` is no longer alice's contact: gone from every proposal of hers — a group not yet
   * created was made of them, and cannot be now; one that was keeps what it was, without them.
   */
  forgetInNotes(other: string): void {
    for (const note of this.notes) {
      if (!note.invited.includes(other)) continue;
      if (note.state === 'pending') note.state = 'cannot_be_created';
      for (const key of ['invited', 'cannotJoin', 'declined', 'unsent', 'joined', 'seen'] as const) {
        note[key] = note[key].filter((n) => n !== other);
      }
    }
    // A proposal with nobody left in it is forgotten altogether.
    for (let at = this.notes.length - 1; at >= 0; at--) if (this.notes[at]!.invited.length === 0) this.notes.splice(at, 1);
  }

  async group(name: string, id: GroupId): Promise<GroupStatus | undefined> {
    return (await this.chat(name).client.groups()).find((g) => g.groupId === id);
  }

  /** Sim names, as the device ids of a status are. */
  named(members: Array<{ deviceId: string }>): string[] {
    return members.map((m) => this.nameOfDevice(m.deviceId));
  }

  /** A frame from `from`'s device to `to`, encrypted as theirs would be: what a hand-made client could send. */
  async rawSend(from: string, to: string, payload: Payload, { lasting = false } = {}): Promise<void> {
    const identity = this.profiles.load(from);
    const socket = new WebSocket(`${this.crowd.url}/?auth=${createAuthToken(identity, Math.floor(Date.now() / 1000))}`);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('could not connect'));
    });
    const answered = new Promise<void>((resolve) => {
      socket.onmessage = (event) => String(event.data).includes('"sent"') && resolve();
    });
    socket.send(
      JSON.stringify({ action: 'send', to: this.idOf(to), ciphertext: encryptFor(identity, this.idOf(to), payload), ...(lasting && { lasting: true }) }),
    );
    await answered;
    socket.close();
  }
}

/** Everyone in `names` is shown the invitation `id`, joins, and the group is created for them and its creator (alice). */
async function joinAll(sim: Simulation, names: string[], id: GroupId): Promise<void> {
  await sim.until(`${names.join(' and ')} to be shown it`, () => names.every((n) => sim.heard(n).invitations.some((i) => i.groupId === id)));
  for (const n of names) await sim.answer(n, 'join', id);
  await sim.until('everyone to be told it is created', () =>
    sim.heard('alice').statuses.some((s) => s.what === 'created' && s.status.groupId === id) &&
    names.every((n) => sim.heard(n).results.some((r) => r.invitation.groupId === id && r.result === 'created')),
  );
}

type Scene = { title: string; run: (sim: Simulation) => Promise<void> };

const SCENES: Scene[] = [
  {
    title: 'people who all know each other: a group that can be made',
    async run(sim) {
      const bobSees = sim.invitationSince('bob', sim.heard('bob').invitations.length);
      const carolSees = sim.invitationSince('carol', sim.heard('carol').invitations.length);
      const proposal = await sim.proposeNoted('alice', ['bob', 'carol']);
      const [bob, carol] = [await bobSees, await carolSees];
      sim.check('the group is named by its members: no name was chosen', proposal.name, 'AZ - BB - CD');
      sim.check('bob is shown it by that name, and can join', [bob?.name, bob?.joinable], ['AZ - BB - CD', true]);
      sim.check('carol too', [carol?.name, carol?.joinable], ['AZ - BB - CD', true]);
      await sim.quiet();
      sim.check('nobody has anything to say yet: alice is told nothing', sim.heard('alice').statuses.length, 0);
      const group = await sim.groups('alice').then((g) => g.find((x) => x.groupId === proposal.groupId));
      sim.check('the group is pending', group?.state, 'pending');
    },
  },
  {
    title: '"> seen": only when the person says so, and only seen — not joined',
    async run(sim) {
      const id = sim.notes[0]!.id;
      await sim.chat('bob').seen();
      await sim.until('alice to be told bob saw it', () => sim.heard('alice').statuses.some((s) => s.what === 'seen'));
      sim.note(id).seen.push('bob');
      const group = await sim.groups('alice').then((g) => g.find((x) => x.groupId === id));
      sim.check('alice is told who: bob, not carol — carol never typed "> seen"', sim.named(group?.seen ?? []), ['bob']);
      sim.check('the group is still pending: seen is not joined', group?.state, 'pending');
      await sim.chat('bob').seen();
      await sim.quiet();
      sim.check('a second "> seen" says nothing more', sim.heard('alice').statuses.filter((s) => s.what === 'seen').length, 1);
    },
  },
  {
    title: 'the happy path, to the end: everyone can join, sees it, joins — and the group is created, for each of them',
    async run(sim) {
      const names = ['bob', 'beth', 'carol'];
      const before = Object.fromEntries(names.map((n) => [n, sim.heard(n).invitations.length]));
      const told = sim.heard('alice').statuses.length;
      const proposal = await sim.proposeNoted('alice', names, { seen: names, joined: names, state: 'created', tag: 'happy path' });
      const shown = await Promise.all(names.map((n) => sim.invitationSince(n, before[n]!)));
      sim.check('alice sees the group as its four members', proposal.name, 'AZ - BB - BB2 - CD');
      sim.check(
        'each of the three is shown it, can join, and knows everyone — as each calls them',
        shown.map((i) => [i?.name, i?.joinable, i?.strangers]),
        [
          ['AZ - BB - BB - CD', true, 0], // bob: beth is BB in his list, and he is BB too
          ['AZ - BB - BB - CD', true, 0], // beth: the same, of bob
          ['AZ - BB - BB2 - CD', true, 0], // carol: her list has BB and BB2
        ],
      );
      await sim.quiet();
      sim.check('nobody says they cannot join: alice hears nothing', sim.heard('alice').statuses.length, told);
      sim.step('each types "> seen". Carol never did for scene 1’s invitation, and "> seen" says everything printed since: both');
      for (const name of names) await sim.chat(name).seen();
      sim.notes[0]!.seen.push('carol');
      await sim.until('alice to be told, for both groups', () => sim.heard('alice').statuses.slice(told).filter((s) => s.what === 'seen').length >= 4);
      await sim.quiet();

      sim.step('bob and beth join, as `cli join` does; carol has not yet');
      const joined = sim.heard('alice').statuses.length;
      await sim.answer('bob', 'join', proposal.groupId);
      await sim.answer('beth', 'join', proposal.groupId);
      await sim.until('alice to be told bob and beth joined', () => sim.heard('alice').statuses.slice(joined).filter((s) => s.what === 'joined').length >= 2);
      await sim.quiet();
      let group = await sim.groups('alice').then((g) => g.find((x) => x.groupId === proposal.groupId));
      sim.check('two of three: the group is still pending, and alice is in no group', [group?.state, sim.named(group?.joined ?? []).sort(), (await sim.chat('alice').client.establishedGroups()).length], ['pending', ['beth', 'bob'], 0]);
      sim.check('and nobody has been told it is created', [sim.heard('bob').results.length, sim.heard('beth').results.length], [0, 0]);

      sim.step('carol joins: the last');
      await sim.answer('carol', 'join', proposal.groupId);
      await sim.until('alice to be told it is created', () => sim.heard('alice').statuses.some((s) => s.what === 'created' && s.status.groupId === proposal.groupId));
      await sim.until('each of the three to be told', () => names.every((n) => sim.heard(n).results.some((r) => r.invitation.groupId === proposal.groupId && r.result === 'created')));
      group = await sim.groups('alice').then((g) => g.find((x) => x.groupId === proposal.groupId));
      sim.check('alice: created, everyone joined', [group?.state, sim.named(group?.joined ?? []).sort()], ['created', ['beth', 'bob', 'carol']]);
      sim.check(
        'alice was told, in order: joined, joined, joined, created',
        sim.heard('alice').statuses.slice(joined).filter((s) => s.status.groupId === proposal.groupId).map((s) => s.what),
        ['joined', 'joined', 'joined', 'created'],
      );
      const everyone = ['alice', ...names];
      const rosters = await Promise.all(everyone.map((n) => sim.rosterOf(n, proposal.groupId)));
      const want = everyone.map((n) => sim.idOf(n)).sort();
      sim.check('each of the four has the same group, of the same four devices', rosters, everyone.map(() => want));
      const named = await Promise.all(everyone.map(async (n) => (await sim.crowd.newClient(sim.person(n)).establishedGroups()).find((g) => g.id === proposal.groupId)?.name));
      sim.check('and names it its own way', named, ['AZ - BB - BB2 - CD', 'AZ - BB - BB - CD', 'AZ - BB - BB - CD', 'AZ - BB - BB2 - CD']);
    },
  },
  {
    title: 'a group someone declines: cancelled, for the one who joined and the one who had not answered',
    async run(sim) {
      const names = ['bob', 'beth', 'dave'];
      const before = Object.fromEntries(names.map((n) => [n, sim.heard(n).invitations.length]));
      const told = sim.heard('alice').statuses.length;
      const proposal = await sim.proposeNoted('alice', names, { state: 'cannot_be_created', joined: ['bob'], declined: ['dave'] });
      await Promise.all(names.map((n) => sim.invitationSince(n, before[n]!)));
      await sim.answer('bob', 'join', proposal.groupId);
      await sim.until('alice to be told bob joined', () => sim.heard('alice').statuses.slice(told).some((s) => s.what === 'joined'));
      sim.step('dave says no. A choice: alice is told it as one, not as "cannot join"');
      await sim.answer('dave', 'decline', proposal.groupId);
      await sim.until('alice to be told dave declined', () => sim.heard('alice').statuses.slice(told).some((s) => s.what === 'declined'));
      await sim.until('bob and beth to be told it is cancelled', () => ['bob', 'beth'].every((n) => sim.heard(n).results.some((r) => r.invitation.groupId === proposal.groupId)));
      const group = await sim.groups('alice').then((g) => g.find((x) => x.groupId === proposal.groupId));
      sim.check('the group cannot be created, and alice knows who declined', [group?.state, sim.named(group?.declined ?? []), sim.named(group?.cannotJoin ?? [])], ['cannot_be_created', ['dave'], []]);
      sim.check('bob, who joined, and beth, who had not answered, are told it is cancelled', ['bob', 'beth'].map((n) => sim.heard(n).results.find((r) => r.invitation.groupId === proposal.groupId)?.result), ['cancelled', 'cancelled']);
      await sim.quiet();
      sim.check('dave, who said no, is told nothing more', sim.heard('dave').results.filter((r) => r.invitation.groupId === proposal.groupId), []);
      const held = await sim.invitations('beth');
      sim.check('beth has it as cancelled, and can no longer join it', held.find((i) => i.groupId === proposal.groupId)?.state, 'cancelled');
      const late = await sim.answer('beth', 'join', proposal.groupId);
      sim.check('joining it is refused', late.error, 'that invitation is not waiting for an answer: it is cancelled');
      sim.check('nothing is created: alice is still in the one group', (await sim.chat('alice').client.establishedGroups()).length, 1);
    },
  },
  {
    title: 'two invitees who have not met: each device says so by itself, and the group cannot be created',
    async run(sim) {
      const erinSees = sim.invitationSince('erin', sim.heard('erin').invitations.length);
      const carolSees = sim.invitationSince('carol', sim.heard('carol').invitations.length);
      const before = sim.heard('alice').statuses.length;
      const results = [sim.heard('erin').results.length, sim.heard('carol').results.length];
      const proposal = await sim.proposeNoted('alice', ['erin', 'carol'], { state: 'cannot_be_created', cannotJoin: ['erin', 'carol'] });
      const [erin, carol] = [await erinSees, await carolSees];
      sim.check('erin sees the group as far as she knows it: the other is a ?', [erin?.name, erin?.strangers, erin?.joinable], ['AZ - EF - ?', 1, false]);
      sim.check('carol likewise', [carol?.name, carol?.strangers, carol?.joinable], ['AZ - ? - CD', 1, false]);
      await sim.until('alice to hear both', () => sim.heard('alice').statuses.length >= before + 2);
      const told = sim.heard('alice').statuses.slice(before);
      sim.check('alice is told by both', told.map((s) => `${s.from} ${s.what}`).sort(), ['carol cannot_join', 'erin cannot_join']);
      const group = await sim.group('alice', proposal.groupId);
      sim.check('all or nothing: the group cannot be created', group?.state, 'cannot_be_created');
      sim.check('and she knows who said so, not who they have not met', sim.named(group?.cannotJoin ?? []).sort(), ['carol', 'erin']);
      await sim.quiet();
      sim.check('both said so themselves, so neither is told it is cancelled', [sim.heard('erin').results.length - results[0]!, sim.heard('carol').results.length - results[1]!], [0, 0]);
    },
  },
  {
    title: 'three invitees, one pair unmet: only the people concerned speak — and the one who could join is told it cannot be',
    async run(sim) {
      const before = sim.heard('alice').statuses.length;
      const bobSees = sim.invitationSince('bob', sim.heard('bob').invitations.length);
      const proposal = await sim.proposeNoted('alice', ['bob', 'carol', 'erin'], { state: 'cannot_be_created', cannotJoin: ['carol', 'erin'] });
      const bob = await bobSees;
      sim.check('bob knows alice, carol and erin: he can join', [bob?.name, bob?.joinable], ['AZ - BB - CD - EF', true]);
      await sim.until('alice to hear carol and erin', () => sim.heard('alice').statuses.length >= before + 2);
      await sim.until('bob to be told it is cancelled', () => sim.heard('bob').results.some((r) => r.invitation.groupId === proposal.groupId));
      const told = sim.heard('alice').statuses.slice(before).map((s) => s.from).sort();
      sim.check('alice hears carol and erin — and nothing from bob', told, ['carol', 'erin']);
      const group = await sim.group('alice', proposal.groupId);
      sim.check('so the unmet pair is between the two who spoke', sim.named(group?.cannotJoin ?? []).sort(), ['carol', 'erin']);
      sim.check('bob, who could join, is told it will not be', sim.heard('bob').results.at(-1)?.result, 'cancelled');
      const refused = await sim.answer('bob', 'join', proposal.groupId);
      sim.check('and cannot join it now', refused.error, 'that invitation is not waiting for an answer: it is cancelled');
    },
  },
  {
    title: 'what a group cannot be: fewer than three, a repeat, yourself, a stranger',
    async run(sim) {
      const invitations = () => PEOPLE.reduce((n, p) => n + sim.heard(p.name).invitations.length, 0);
      const refused = async (what: string, to: string[], expected: string, options: { handMade?: boolean } = {}) => {
        const before = invitations();
        const { error } = await sim.propose('alice', to, options);
        sim.check(`refused — ${what}`, error, expected);
        await sim.quiet();
        sim.check('  and nothing was sent', invitations(), before);
      };
      await refused('one invitee is a conversation', ['bob'], 'a group is at least 3 people, you included: invite at least 2');
      await refused('the same person twice is asked once: still one', ['bob', 'bob'], 'a group is at least 3 people, you included: invite at least 2');
      // The command looks each name up in her own list: she has no AZ, and no HJ.
      await refused('yourself: she has no contact called AZ', ['alice', 'bob'], 'no contact called');
      await refused('hugo is bob’s and carol’s contact, not hers', ['bob', 'hugo'], 'no contact called');
      // A client that skipped the lookup meets the library's own refusal.
      await refused('the library too: someone twice', ['bob', 'carol', 'bob'], 'someone is in the list twice', { handMade: true });
      await refused('the library too: yourself', ['alice', 'bob'], 'you are in your own group already', { handMade: true });
      await refused('the library too: someone who is not a contact', ['bob', 'hugo'], 'not a contact', { handMade: true });
    },
  },
  {
    title: 'nicknames, and two with the same initials: each device names the group its own way',
    async run(sim) {
      const list = new ContactList(sim.profiles.contactBook('alice'));
      await list.setAlias(sim.idOf('bob'), 'Bobby');
      await new ContactList(sim.profiles.contactBook('bob')).setAlias(sim.idOf('alice'), 'Coach');
      sim.step('alice calls bob "Bobby", and bob calls alice "Coach" — each only on their own device');
      const bobSees = sim.invitationSince('bob', sim.heard('bob').invitations.length);
      const bethSees = sim.invitationSince('beth', sim.heard('beth').invitations.length);
      const proposal = await sim.proposeNoted('alice', ['bob', 'beth']);
      const [bob, beth] = [await bobSees, await bethSees];
      sim.check('alice: her nickname for bob, and the label that tells beth from bob', proposal.name, 'AZ - Bobby - BB2');
      sim.check('bob: his own name for alice; himself and beth are both BB', bob?.name, 'Coach - BB - BB');
      sim.check('beth: alice as AZ, bob and herself both BB', beth?.name, 'AZ - BB - BB');
      sim.step('(a finding: on bob\'s and beth\'s screens two members read the same — nothing tells them apart there)');
    },
  },
  {
    title: 'an invitee offline: the invitation waits for him; he joins when he is back, and the group is created for both',
    async run(sim) {
      await sim.closeChat('dave');
      const proposal = await sim.proposeNoted('alice', ['bob', 'dave'], { seen: ['dave'], joined: ['bob', 'dave'], state: 'created', tag: 'dave offline' });
      sim.step('the invitation waits on the server for dave, a day at most; bob joins meanwhile');
      await sim.until('bob to be shown it', () => sim.heard('bob').invitations.some((i) => i.groupId === proposal.groupId));
      await sim.answer('bob', 'join', proposal.groupId);
      await sim.until('alice to be told bob joined', () => sim.heard('alice').statuses.some((s) => s.status.groupId === proposal.groupId && s.what === 'joined'));
      await sim.quiet();
      sim.check('bob has joined; it is pending, waiting for dave', (await sim.group('alice', proposal.groupId))?.state, 'pending');
      const first = sim.heard('dave').invitations.length;
      await sim.openChat('dave');
      const dave = await sim.invitationSince('dave', first);
      sim.check('dave is shown it when he opens his chat', [dave?.groupId, dave?.joinable], [proposal.groupId, true]);
      const told = sim.heard('alice').statuses.length;
      await sim.chat('dave').seen();
      await sim.until('alice to be told dave saw it', () => sim.heard('alice').statuses.slice(told).some((s) => s.from === 'dave' && s.what === 'seen'));
      await sim.answer('dave', 'join', proposal.groupId);
      await sim.until('alice to be told it is created', () => sim.heard('alice').statuses.some((s) => s.status.groupId === proposal.groupId && s.what === 'created'));
      await sim.until('bob and dave to be told', () => ['bob', 'dave'].every((n) => sim.heard(n).results.some((r) => r.invitation.groupId === proposal.groupId && r.result === 'created')));
      const rosters = await Promise.all(['alice', 'bob', 'dave'].map((n) => sim.rosterOf(n, proposal.groupId)));
      const want = ['alice', 'bob', 'dave'].map((n) => sim.idOf(n)).sort();
      sim.check('created for the three, the last to join the one who was away', rosters, [want, want, want]);
    },
  },
  {
    title: 'the creator is away when the answers come: they wait for her',
    async run(sim) {
      await sim.closeChat('alice');
      const before = sim.heard('alice').statuses.length;
      const [erin0, frank0] = [sim.heard('erin').invitations.length, sim.heard('frank').invitations.length];
      const proposal = await sim.proposeNoted('alice', ['erin', 'frank'], { state: 'cannot_be_created', cannotJoin: ['erin', 'frank'], tag: 'frank sinks it' });
      await sim.until('erin and frank to be shown it', () => sim.heard('erin').invitations.length > erin0 && sim.heard('frank').invitations.length > frank0);
      await sim.quiet();
      sim.check('alice, away, has heard nothing', sim.heard('alice').statuses.length, before);
      sim.step('alice opens her chat: what waited for her comes');
      await sim.openChat('alice');
      await sim.until('alice to hear erin and frank', () => sim.heard('alice').statuses.length >= before + 2);
      const group = await sim.group('alice', proposal.groupId);
      sim.check('she is told both, and the group cannot be created', [group?.state, sim.named(group?.cannotJoin ?? []).sort()], ['cannot_be_created', ['erin', 'frank']]);
    },
  },
  {
    title: 'the creator is away when the last one joins: created when she is back, and told to each',
    async run(sim) {
      await sim.closeChat('alice');
      const proposal = await sim.proposeNoted('alice', ['beth', 'carol'], { state: 'created', joined: ['beth', 'carol'] });
      await sim.until('beth and carol to be shown it', () => ['beth', 'carol'].every((n) => sim.heard(n).invitations.some((i) => i.groupId === proposal.groupId)));
      await sim.answer('beth', 'join', proposal.groupId);
      await sim.answer('carol', 'join', proposal.groupId);
      await sim.quiet();
      const told = [sim.heard('beth').results.length, sim.heard('carol').results.length];
      sim.step('both have joined. With alice away, nobody can say it is created: it waits for her');
      sim.step('alice opens her chat: both joins come, and it is created — and she tells each');
      const statuses = sim.heard('alice').statuses.length;
      await sim.openChat('alice');
      await sim.until('alice to be told it is created', () => sim.heard('alice').statuses.slice(statuses).some((s) => s.what === 'created'));
      await sim.until('beth and carol to be told', () => sim.heard('beth').results.length > told[0]! && sim.heard('carol').results.length > told[1]!);
      const rosters = await Promise.all(['alice', 'beth', 'carol'].map((n) => sim.rosterOf(n, proposal.groupId)));
      const want = ['alice', 'beth', 'carol'].map((n) => sim.idOf(n)).sort();
      sim.check('created for the three', rosters, [want, want, want]);
      sim.check('in the order alice heard it', sim.heard('alice').statuses.slice(statuses).filter((s) => s.status.groupId === proposal.groupId).map((s) => s.what), ['joined', 'joined', 'created']);
    },
  },
  {
    title: 'an invitee closes the chat the moment the invitation is printed: the answer still goes',
    async run(sim) {
      const before = sim.heard('alice').statuses.length;
      const ginaSees = sim.invitationSince('gina', sim.heard('gina').invitations.length);
      const proposal = await sim.proposeNoted('alice', ['gina', 'dave'], { state: 'cannot_be_created', cannotJoin: ['gina', 'dave'] });
      await ginaSees;
      await sim.closeChat('gina'); // straight away, without waiting
      await sim.until('alice to hear gina and dave', () => sim.heard('alice').statuses.length >= before + 2);
      const group = await sim.group('alice', proposal.groupId);
      sim.check('alice hears gina, who closed at once, and dave', sim.named(group?.cannotJoin ?? []).sort(), ['dave', 'gina']);
      await sim.openChat('gina');
    },
  },
  {
    title: 'the app is closed before the invitation is answered: the device kept it, and answers later',
    async run(sim) {
      const proposal = await sim.proposeNoted('alice', ['beth', 'carol'], { state: 'created', joined: ['beth', 'carol'] });
      await sim.until('beth and carol to be shown it', () => ['beth', 'carol'].every((n) => sim.heard(n).invitations.some((i) => i.groupId === proposal.groupId)));
      await sim.closeChat('beth');
      await sim.closeChat('carol');
      sim.step('both apps are closed. The server has let go of the invitations: they were acknowledged on arrival');
      const held = await sim.invitations('beth');
      sim.check('beth’s device still has it, to answer', held.find((i) => i.groupId === proposal.groupId)?.state, 'invited');
      const results = [sim.heard('beth').results.length, sim.heard('carol').results.length];
      await sim.answer('beth', 'join', proposal.groupId);
      await sim.answer('carol', 'join', proposal.groupId);
      await sim.until('alice to be told it is created', () => sim.heard('alice').statuses.some((s) => s.status.groupId === proposal.groupId && s.what === 'created'));
      sim.step('beth and carol open their chats: alice’s word that it is created waited for them');
      await sim.openChat('beth');
      await sim.openChat('carol');
      await sim.until('beth and carol to be told', () => sim.heard('beth').results.length > results[0]! && sim.heard('carol').results.length > results[1]!);
      const rosters = await Promise.all(['alice', 'beth', 'carol'].map((n) => sim.rosterOf(n, proposal.groupId)));
      const want = ['alice', 'beth', 'carol'].map((n) => sim.idOf(n)).sort();
      sim.check('created for the three', rosters, [want, want, want]);
    },
  },
  {
    title: 'read and seen are two receipts: one "> seen", and each thing gets its own',
    async run(sim) {
      await sim.chat('alice').write('gina', 'see you at 8');
      await sim.until('gina to be shown it', () => sim.heard('gina').lines.some((l) => l.includes('see you at 8')));
      const invitations = sim.heard('gina').invitations.length;
      const proposal = await sim.proposeNoted('alice', ['gina', 'carol'], { seen: ['gina'] });
      await sim.invitationSince('gina', invitations);
      const before = sim.heard('alice').lines.length;
      const told = await sim.chat('gina').seen();
      sim.check('one "> seen" says both: a message read, an invitation seen', [told.messages, told.invitations], [1, 1]);
      await sim.until('alice to be told both', () => {
        const lines = sim.heard('alice').lines.slice(before);
        return lines.some((l) => l.startsWith('> read')) && lines.some((l) => l.includes('has seen the invitation'));
      });
      await sim.quiet();
      const lines = sim.heard('alice').lines.slice(before);
      sim.check(
        'alice: the message is read once, the invitation seen once — the invitation is not "read"',
        [lines.filter((l) => l.startsWith('> read')).length, lines.filter((l) => l.includes('has seen the invitation')).length],
        [1, 1],
      );
      sim.check('the group is still pending', (await sim.group('alice', proposal.groupId))?.state, 'pending');
    },
  },
  {
    title: 'the server has lost a contact: alice’s book has ivan, the server does not — so the group cannot be made, and the others are told at once',
    async run(sim) {
      const ivan = sim.idOf('ivan');
      // Bob and carol have ivan too, on their devices: they could join.
      for (const name of ['bob', 'carol']) await sim.profiles.contactBook(name).put({ deviceId: ivan, initials: 'IJ', label: 'IJ' });
      const before = [sim.heard('bob').results.length, sim.heard('carol').results.length];
      // Her command syncs her list with the server's when it connects (D21), which would drop
      // ivan. So the server has to lose him after that — a race, rare — and her book has him.
      const { proposal } = await sim.propose('alice', ['bob', 'carol', 'ivan'], {
        handMade: true,
        between: async () => {
          sim.step('(after her command has synced, the server loses ivan: her book still has him)');
          await sim.profiles.contactBook('alice').put({ deviceId: ivan, initials: 'IJ', label: 'IJ' });
        },
      });
      if (!proposal) throw new Error('should have been proposed');
      sim.check('the server refuses ivan, and she is told it', proposal.refused.map((m) => m.name), ['IJ']);
      sim.check('the others were asked', proposal.invited.map((m) => m.name), ['Bobby', 'CD']); // her names for them
      sim.notes.push({ scene: sim.scene, creator: 'alice', id: proposal.groupId, name: proposal.name, state: 'cannot_be_created', invited: ['bob', 'carol', 'ivan'], cannotJoin: [], declined: [], unsent: ['ivan'], joined: [], seen: [] });
      await sim.until('bob and carol to be told', () => sim.heard('bob').results.length > before[0]! && sim.heard('carol').results.length > before[1]!);
      const seen = ['bob', 'carol'].map((n) => sim.heard(n).invitations.at(-1));
      sim.check('they could join — they know ivan — and are told it cannot be, at once', [seen.map((i) => i?.joinable), sim.heard('bob').results.at(-1)?.result], [[true, true], 'cancelled']);
      sim.check('her own name for it, asked of the whole list', proposal.name, 'AZ - Bobby - CD - IJ');
      const group = await sim.group('alice', proposal.groupId);
      sim.check('alice sees why: the server would not take it', [group?.state, sim.named(group?.unsent ?? [])], ['cannot_be_created', ['ivan']]);
      for (const name of ['alice', 'bob', 'carol']) await sim.profiles.contactBook(name).remove(ivan);
      // Ivan is not in her book now, so her list of the group no longer names him; it is what it was.
      const note = sim.notes.at(-1)!;
      note.invited = ['bob', 'carol'];
      note.unsent = [];
    },
  },
  {
    title: 'the devices decide, not the server: dave and gina have met, on their devices only',
    async run(sim) {
      const [dave, gina] = [sim.idOf('dave'), sim.idOf('gina')];
      await sim.profiles.contactBook('dave').put({ deviceId: gina, initials: 'GH', label: 'GH' });
      await sim.profiles.contactBook('gina').put({ deviceId: dave, initials: 'DE', label: 'DE' });
      sim.step('(dave and gina have each other in their books; the server has no such contact)');
      const daveSees = sim.invitationSince('dave', sim.heard('dave').invitations.length);
      const ginaSees = sim.invitationSince('gina', sim.heard('gina').invitations.length);
      const proposal = await sim.proposeNoted('alice', ['dave', 'gina', 'carol']);
      const [d, g] = [await daveSees, await ginaSees];
      sim.check('dave can join, on what his device knows', [d?.name, d?.joinable], ['AZ - DE - GH - CD', true]);
      sim.check('so can gina', [g?.name, g?.joinable], ['AZ - DE - GH - CD', true]);
      await sim.quiet();
      sim.check('nobody says otherwise: the group is pending', (await sim.group('alice', proposal.groupId))?.state, 'pending');
      sim.step('(their messages to each other would be refused by the server, D19: for the next step)');
      await sim.profiles.contactBook('dave').remove(gina);
      await sim.profiles.contactBook('gina').remove(dave);
    },
  },
  {
    title: 'answers and results nobody should believe — and a lie nothing can check',
    async run(sim) {
      const [bob0, carol0] = [sim.heard('bob').invitations.length, sim.heard('carol').invitations.length];
      const proposal = await sim.proposeNoted('alice', ['bob', 'carol'], { state: 'cannot_be_created', joined: ['bob'], cannotJoin: ['carol'], seen: ['bob'] });
      await sim.invitationSince('bob', bob0);
      await sim.invitationSince('carol', carol0);
      const bobInvitation = sim.heard('bob').invitations.at(-1)!;
      const carolInvitation = sim.heard('carol').invitations.at(-1)!;
      const before = sim.heard('alice').statuses.length;
      const lines = sim.heard('alice').lines.length;
      const answer = (id: GroupId, how: 'cannot_join' | 'join' | 'decline' = 'cannot_join'): Payload => ({ v: 1, type: 'group_answer', id, answer: how });

      sim.step('on alice’s side — dave, alice’s contact, not invited to this group, says he cannot join it, and then that he joins');
      await sim.rawSend('dave', 'alice', answer(proposal.groupId));
      await sim.rawSend('dave', 'alice', answer(proposal.groupId, 'join'));
      sim.step('bob says he joins a group alice never proposed');
      await sim.rawSend('bob', 'alice', answer(newGroupId(), 'join'));
      sim.step('bob names carol’s invitation as seen, and names his own as read');
      await sim.rawSend('bob', 'alice', { v: 1, type: 'group_seen', ids: [carolInvitation.messageId] });
      await sim.rawSend('bob', 'alice', { v: 1, type: 'read', ids: [bobInvitation.messageId] }, { lasting: true });
      sim.step('bob asks that his "seen" and his "join" last, as only read receipts may');
      await sim.rawSend('bob', 'alice', { v: 1, type: 'group_seen', ids: [bobInvitation.messageId] }, { lasting: true });
      await sim.rawSend('bob', 'alice', answer(proposal.groupId, 'join'), { lasting: true });
      await sim.quiet();
      sim.check('alice is told none of it', [sim.heard('alice').statuses.length - before, sim.heard('alice').lines.length - lines], [0, 0]);
      sim.check('the group is as it was', (await sim.group('alice', proposal.groupId))?.state, 'pending');

      sim.step('bob says "seen" for his own invitation, properly — and again');
      await sim.rawSend('bob', 'alice', { v: 1, type: 'group_seen', ids: [bobInvitation.messageId] });
      await sim.rawSend('bob', 'alice', { v: 1, type: 'group_seen', ids: [bobInvitation.messageId] });
      await sim.until('alice to be told', () => sim.heard('alice').statuses.length > before);
      await sim.quiet();
      sim.check('it counts once', sim.heard('alice').statuses.length - before, 1);

      sim.step('bob joins, as he would, and then says no as well, and joins again — the first counts');
      await sim.answer('bob', 'join', proposal.groupId);
      await sim.until('alice to be told bob joined', () => sim.heard('alice').statuses.some((s) => s.from === 'bob' && s.what === 'joined' && s.status.groupId === proposal.groupId));
      await sim.rawSend('bob', 'alice', answer(proposal.groupId, 'decline'));
      await sim.rawSend('bob', 'alice', answer(proposal.groupId, 'join'));
      await sim.quiet();
      sim.check('a change of mind is not believed: bob is joined, and nobody declined', await sim.group('alice', proposal.groupId).then((g) => [sim.named(g?.joined ?? []), g?.declined.length]), [['bob'], 0]);

      sim.step('on bob’s side — what claims to say how the group ended');
      const tags = (...names: string[]) => names.map((n) => groupMemberTag(sim.idOf('alice'), proposal.groupId, sim.idOf(n)));
      const ended = sim.heard('bob').results.length;
      sim.step('carol says the group is created, and then cancelled: she is not its creator');
      await sim.rawSend('carol', 'bob', { v: 1, type: 'group_result', id: proposal.groupId, result: 'created', members: tags('alice', 'bob', 'carol') });
      await sim.rawSend('carol', 'bob', { v: 1, type: 'group_result', id: proposal.groupId, result: 'cancelled' });
      sim.step('alice says it is created, with another list than the one bob joined — and, asked to last, with the right one');
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_result', id: proposal.groupId, result: 'created', members: tags('alice', 'bob', 'dave') });
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_result', id: proposal.groupId, result: 'created', members: tags('alice', 'bob', 'carol') }, { lasting: true });
      sim.step('alice says a group nobody invited bob to is cancelled');
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_result', id: newGroupId(), result: 'cancelled' });
      await sim.quiet();
      sim.check('bob believes none of it: he has joined, and waits', [sim.heard('bob').results.length - ended, (await sim.invitations('bob')).find((i) => i.groupId === proposal.groupId)?.state], [0, 'joined']);
      sim.check('and is in no such group', await sim.rosterOf('bob', proposal.groupId), undefined);

      sim.step('carol, who can join, says she cannot — a lie nothing can check, twice');
      await sim.rawSend('carol', 'alice', answer(proposal.groupId));
      await sim.rawSend('carol', 'alice', answer(proposal.groupId));
      await sim.until('alice to believe it', () => sim.heard('alice').statuses.some((s) => s.what === 'cannot_join' && s.from === 'carol' && s.status.groupId === proposal.groupId));
      await sim.quiet();
      sim.check('it is believed — once (a finding, accepted: the creator cannot know, D28)', sim.heard('alice').statuses.filter((s) => s.what === 'cannot_join' && s.status.groupId === proposal.groupId).length, 1);
      await sim.until('bob, who joined, to be told it is cancelled', () => sim.heard('bob').results.some((r) => r.invitation.groupId === proposal.groupId));
      sim.check('and a lie ends the group for bob, who had joined', sim.heard('bob').results.at(-1)?.result, 'cancelled');
    },
  },
  {
    title: 'an invitation that does not list you, and one asked to last: neither is shown as it is',
    async run(sim) {
      const id = newGroupId();
      const tags = (...names: string[]) => names.map((n) => groupMemberTag(sim.idOf('alice'), id, sim.idOf(n)));
      const before = sim.heard('bob').invitations.length;
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_invite', id, members: tags('alice', 'carol', 'dave') });
      const invitation = await sim.invitationSince('bob', before);
      sim.check('bob is told it does not list him, and cannot join', [invitation?.listed, invitation?.joinable], [false, false]);
      sim.check('the line says so', sim.heard('bob').lines.some((l) => l.includes('does not list you: ignored')), true);
      sim.check('and it is not kept: he has nothing to answer for it', (await sim.crowd.newClient(sim.person('bob')).invitations()).some((i) => i.groupId === id), false);

      const id2 = newGroupId();
      const again = sim.heard('bob').invitations.length;
      await sim.rawSend(
        'alice',
        'bob',
        { v: 1, type: 'group_invite', id: id2, members: [sim.idOf('alice'), sim.idOf('bob'), sim.idOf('carol')].map((d) => groupMemberTag(sim.idOf('alice'), id2, d)) },
        { lasting: true },
      );
      await sim.quiet();
      sim.check('one asked to last is not shown: only receipts may last', sim.heard('bob').invitations.length, again);
    },
  },
  {
    title: 'what a person cannot answer: what is over, what they could not join, what they do not have, what is a day old',
    async run(sim) {
      const cancelled = sim.notes.find((n) => n.scene === 4)!; // bob and beth were told it is cancelled
      const cannot = sim.notes.find((n) => n.scene === 5)!; // erin said she cannot join it
      const created = sim.notes.find((n) => n.tag === 'happy path')!;
      const refuses = async (who: string, how: 'join' | 'decline', id: GroupId, expected: string) => {
        const told = sim.heard('alice').statuses.length;
        const { error } = await sim.answer(who, how, id);
        await sim.quiet();
        sim.check(`${who} cannot ${how}: ${expected}`, [error, sim.heard('alice').statuses.length - told], [expected, 0]);
      };
      await refuses('bob', 'join', cancelled.id, 'that invitation is not waiting for an answer: it is cancelled');
      await refuses('erin', 'join', cannot.id, 'that invitation is not waiting for an answer: it is cannot join');
      await refuses('erin', 'decline', cannot.id, 'that invitation is not waiting for an answer: it is cannot join');
      await refuses('bob', 'decline', created.id, 'that invitation is not waiting for an answer: it is created');
      await refuses('hugo', 'join', created.id, 'no invitation');

      // An invitation a day old: written into bob's file as it would have been yesterday.
      const yesterday = Math.floor(Date.now() / 1000) - 25 * 60 * 60;
      const id = newGroupId();
      const alice = sim.idOf('alice');
      await sim.profiles.invitationBook('bob').add({
        creator: alice,
        id,
        messageId: 'yesterday',
        receivedAt: yesterday,
        tags: ['alice', 'bob', 'beth'].map((n) => groupMemberTag(alice, id, sim.idOf(n))),
        status: 'invited',
      });
      await refuses('bob', 'join', id, 'that invitation is not waiting for an answer: it is expired');
    },
  },
  {
    title: 'a proposal from yesterday, written straight into alice’s file: expired — and a failure, which stays one',
    async run(sim) {
      const book = sim.profiles.proposalBook('alice');
      const old = newGroupId();
      const yesterday = Math.floor(Date.now() / 1000) - 25 * 60 * 60;
      const base = { createdAt: yesterday, cannotJoin: [], declined: [], unsent: [], told: [], created: false };
      await book.put({ ...base, id: old, invitees: [sim.idOf('bob'), sim.idOf('carol')], seen: [sim.idOf('bob')], joined: [sim.idOf('bob')], failed: false });
      const failed = newGroupId();
      await book.put({ ...base, id: failed, invitees: [sim.idOf('beth'), sim.idOf('dave')], cannotJoin: [sim.idOf('dave')], seen: [], joined: [], failed: true });
      sim.notes.push({ scene: sim.scene, creator: 'alice', id: old, name: 'AZ - BB - CD', state: 'expired', invited: ['bob', 'carol'], cannotJoin: [], declined: [], unsent: [], joined: ['bob'], seen: ['bob'] });
      sim.notes.push({ scene: sim.scene, creator: 'alice', id: failed, name: 'AZ - BB - DE', state: 'cannot_be_created', invited: ['beth', 'dave'], cannotJoin: ['dave'], declined: [], unsent: [], joined: [], seen: [] });
      const groups = await sim.groups('alice');
      sim.check('a day and an hour later it is expired, whatever was joined', groups.find((g) => g.groupId === old)?.state, 'expired');
      sim.check('one that failed still has', groups.find((g) => g.groupId === failed)?.state, 'cannot_be_created');
    },
  },
  {
    title: 'a contact removed mid-proposal: it cannot be created, the others are told — and a failure stays a failure',
    async run(sim) {
      const names = ['bob', 'dave', 'beth'];
      const before = Object.fromEntries(names.map((n) => [n, sim.heard(n).invitations.length]));
      const proposal = await sim.proposeNoted('alice', names, { state: 'cannot_be_created', invited: ['bob', 'beth'], joined: ['bob'] });
      await Promise.all(names.map((n) => sim.invitationSince(n, before[n]!)));
      await sim.answer('bob', 'join', proposal.groupId);
      await sim.until('alice to be told bob joined', () => sim.heard('alice').statuses.some((s) => s.from === 'bob' && s.what === 'joined' && s.status.groupId === proposal.groupId));
      const failed = sim.notes.find((n) => n.tag === 'frank sinks it')!; // erin and frank said they cannot join
      sim.step('alice removes dave, then frank');
      await sim.remove('alice', 'dave');
      await sim.remove('alice', 'frank');
      // every group that had dave or frank in it: without them now — and a failure still a failure.
      // Those not yet created were made of them: they cannot be created now.
      sim.forgetInNotes('dave');
      sim.forgetInNotes('frank');
      await sim.until('bob and beth to be told it is cancelled', () => ['bob', 'beth'].every((n) => sim.heard(n).results.some((r) => r.invitation.groupId === proposal.groupId)));
      const groups = await sim.groups('alice');
      const mine = groups.find((g) => g.groupId === proposal.groupId);
      const final = groups.find((g) => g.groupId === failed.id);
      sim.check('the group dave was in cannot be created now: it was made of him', [mine?.state, sim.named(mine?.invited ?? [])], ['cannot_be_created', ['bob', 'beth']]);
      sim.check('bob, who had joined, and beth are told', ['bob', 'beth'].map((n) => sim.heard(n).results.at(-1)?.result), ['cancelled', 'cancelled']);
      sim.check('the one frank helped sink still cannot be created, though frank is gone', [final?.state, sim.named(final?.invited ?? []), sim.named(final?.cannotJoin ?? [])], ['cannot_be_created', ['erin'], ['erin']]);
      sim.check('frank is not in alice’s list any more, and she was told nothing', await sim.crowd.knows(sim.person('alice'), sim.person('frank')), false);
      const made = sim.notes.find((n) => n.tag === 'dave offline')!;
      sim.check('a group already created, with dave in it, is left as it was — without him, on her device: she made it, so he is taken out', (await sim.crowd.newClient(sim.person('alice')).establishedGroups()).find((g) => g.id === made.id)?.members.map((m) => m.name), ['Bobby']);
      await sim.until('bob, who is in it with him, to be told', () => sim.heard('bob').changes.some((c) => c.kind === 'removed' && c.member?.name === 'DE'));
      sim.check('bob is told dave is out of it, and stays', [sim.heard('bob').changes.at(-1)?.group.name, await sim.rosterOf('bob', made.id).then((r) => r?.length)], ['Coach - BB', 2]);
      sim.check('dave is taken out, and told nothing: it is gone from his list', [await sim.rosterOf('dave', made.id), sim.heard('dave').changes.at(-1)?.kind], [undefined, 'taken_out']);
    },
  },
  {
    title: 'a contact removed in a group that exists: the one who removes leaves — unless they made it, and then the other is taken out',
    async run(sim) {
      const join = async (names: string[], id: GroupId) => {
        await sim.until(`${names.join(' and ')} to be shown it`, () => names.every((n) => sim.heard(n).invitations.some((i) => i.groupId === id)));
        for (const n of names) await sim.answer(n, 'join', id);
        await sim.until('everyone to be told it is created', () => ['alice', ...names].every((n) => n === 'alice' ? sim.heard('alice').statuses.some((s) => s.what === 'created' && s.status.groupId === id) : sim.heard(n).results.some((r) => r.invitation.groupId === id && r.result === 'created')));
      };

      sim.step('— a member removes a member');
      const one = await sim.proposeNoted('alice', ['bob', 'erin'], { state: 'created', joined: ['bob', 'erin'], gone: ['bob'], tag: 'bob leaves' });
      await join(['bob', 'erin'], one.groupId);
      const together = ['alice', 'bob', 'erin'].map((n) => sim.idOf(n)).sort();
      sim.check('alice, bob and erin are in it', await Promise.all(['alice', 'bob', 'erin'].map((n) => sim.rosterOf(n, one.groupId))), [together, together, together]);
      const changes = sim.heard('alice').changes.length;
      sim.step('bob, who did not make it, removes erin');
      const first = await sim.remove('bob', 'erin');
      sim.check('bob leaves the group; erin is not told anything of it', [first.left.map((g) => g.name), first.removed], [['Coach - BB - EF'], []]);
      await sim.until('alice to be told bob left', () => sim.heard('alice').changes.length > changes);
      sim.check('alice, who made it, is told: bob left — and nothing of erin', [sim.heard('alice').changes.at(-1)?.kind, sim.heard('alice').changes.at(-1)?.member?.name, sim.heard('alice').changes.at(-1)?.group.name], ['left', 'Bobby', 'AZ - EF']);
      await sim.quiet();
      const rest = ['alice', 'erin'].map((n) => sim.idOf(n)).sort();
      sim.check('bob is out of it; alice and erin are in it, without him — erin, who was removed, stays', await Promise.all(['alice', 'bob', 'erin'].map((n) => sim.rosterOf(n, one.groupId))), [rest, undefined, rest]);
      sim.check('erin is told nothing: she finds bob gone from her list, as a removed contact is', sim.heard('erin').changes.filter((c) => c.group.name.includes('BB')).length, 0);

      sim.step('— the creator removes a member');
      const two = await sim.proposeNoted('alice', ['gina', 'carol'], { state: 'created', joined: ['gina', 'carol'] });
      await join(['gina', 'carol'], two.groupId);
      const all = ['alice', 'gina', 'carol'].map((n) => sim.idOf(n)).sort();
      sim.check('alice, gina and carol are in it', await Promise.all(['alice', 'gina', 'carol'].map((n) => sim.rosterOf(n, two.groupId))), [all, all, all]);
      const carolChanges = sim.heard('carol').changes.length;
      sim.step('alice, who made it, removes gina');
      const second = await sim.remove('alice', 'gina');
      sim.forgetInNotes('gina');
      sim.check('alice stays, and gina is taken out', [second.left, second.removed.map((g) => g.name)], [[], ['AZ - GH - CD']]);
      await sim.until('carol to be told gina is out', () => sim.heard('carol').changes.length > carolChanges);
      sim.check('carol is told: gina was taken out, by alice', [sim.heard('carol').changes.at(-1)?.kind, sim.heard('carol').changes.at(-1)?.member?.name, sim.heard('carol').changes.at(-1)?.group.name], ['removed', 'GH', 'AZ - CD']);
      await sim.quiet();
      const left = ['alice', 'carol'].map((n) => sim.idOf(n)).sort();
      sim.check('alice and carol are in it; gina is out, and was told nothing: it is gone from her list', await Promise.all(['alice', 'gina', 'carol'].map((n) => sim.rosterOf(n, two.groupId))), [left, undefined, left]);
      sim.check('her chat printed nothing of it', [sim.heard('gina').changes.at(-1)?.kind, sim.heard('gina').lines.some((l) => l.includes('taken out'))], ['taken_out', false]);
    },
  },
  {
    title: 'after it is created: the members check it is one group — then speak in it, nickname it, leave it, and its creator deletes it',
    async run(sim) {
      const members = ['bob', 'carol'];
      const proposal = await sim.proposeNoted('alice', members, { state: 'created', joined: members, gone: ['alice', 'bob', 'carol'], tag: 'spoken in, then deleted' });
      await joinAll(sim, members, proposal.groupId);
      const mine = async (name: string) => (await sim.chat(name).client.establishedGroups()).find((g) => g.id === proposal.groupId)!;
      const checks = (name: string, kind: string) => sim.heard(name).checks.filter((c) => c.kind === kind && c.group.id === proposal.groupId).length;

      sim.step('— the check, once, at creation: each member tells the others the list it accepted, and they compare');
      await sim.until('each to have heard from the other two', () => ['alice', ...members].every((n) => checks(n, 'verified') === 2));
      sim.check('each of the three found the other two hold the same list', ['alice', ...members].map((n) => checks(n, 'verified')), [2, 2, 2]);
      sim.check('nobody found a difference', ['alice', ...members].map((n) => checks(n, 'mismatch')), [0, 0, 0]);

      sim.step('— alice says something in the group: one message to each, encrypted for each, saying where it was said');
      const aliceGroup = await mine('alice');
      const receipt = await sim.chat('alice').writeGroup(aliceGroup.ref, 'dinner at 8?');
      sim.check('it went to bob and carol, one message each', [receipt.sent.length, receipt.failed.length, new Set(receipt.sent.map((x) => x.messageId)).size], [2, 0, 2]);
      for (const name of members) {
        const group = await mine(name);
        await sim.until(`${name} to be shown it`, () => sim.heard(name).lines.some((l) => l.includes('dinner at 8?') && l.startsWith('<')));
        sim.check(`${name} is shown it as said in the group — by ${name}'s own name for it`, sim.heard(name).lines.some((l) => l.endsWith(`[${group.name}]  dinner at 8?`)), true);
      }

      sim.step('— carol calls the group something else, on her device only: nothing is sent');
      const heardBefore = ['alice', 'bob', 'carol'].map((n) => sim.heard(n).lines.length);
      const named = await sim.chat('carol').client.setGroupNickname((await mine('carol')).ref, 'Dinner club');
      sim.step(`[carol] $ npm run cli -- group-nickname carol ${aliceGroup.id.slice(0, 6)} "Dinner club"   (no connection needed)`);
      sim.check('carol\'s group is "Dinner club", and keeps its members\' names', [named.name, named.membersName === (await mine('carol')).membersName], ['Dinner club', true]);
      sim.check('alice and bob still name it by its members', [(await mine('alice')).nickname, (await mine('bob')).nickname], [undefined, undefined]);
      await sim.quiet();
      sim.check('nobody is told: no message went to anyone for it', ['alice', 'bob', 'carol'].map((n) => sim.heard(n).lines.length), heardBefore);
      await sim.chat('alice').writeGroup(aliceGroup.ref, 'I booked it');
      await sim.until('carol and bob to be shown it', () => ['carol', 'bob'].every((n) => sim.heard(n).lines.some((l) => l.startsWith('<') && l.endsWith('I booked it'))));
      sim.check('carol is shown it as said in "Dinner club"', sim.heard('carol').lines.some((l) => l.endsWith('[Dinner club]  I booked it')), true);
      const bobGroup = await mine('bob');
      sim.check('bob is shown it by his name for the group', sim.heard('bob').lines.some((l) => l.endsWith(`[${bobGroup.name}]  I booked it`)), true);

      sim.step('— carol leaves: she is out of her book, and alice and bob take her out of theirs');
      const changes = ['alice', 'bob'].map((n) => sim.heard(n).changes.length);
      await sim.chat('carol').client.leaveGroup((await mine('carol')).ref);
      await sim.until('alice and bob to be told', () => ['alice', 'bob'].every((n, i) => sim.heard(n).changes.length > changes[i]!));
      const rest = ['alice', 'bob'].map((n) => sim.idOf(n)).sort();
      sim.check('alice and bob are in it, without carol', await Promise.all(['alice', 'bob', 'carol'].map((n) => sim.rosterOf(n, proposal.groupId))), [rest, rest, undefined]);

      sim.step('— bob is away when alice speaks, and alice then deletes the group: the message still reaches him');
      await sim.closeChat('bob');
      await sim.chat('alice').writeGroup(aliceGroup.ref, 'still there?');
      await sim.chat('alice').client.deleteGroup(aliceGroup.ref);
      sim.check('alice is out of it', await sim.rosterOf('alice', proposal.groupId), undefined);
      await sim.openChat('bob');
      await sim.until('bob to be shown it, and told it is deleted', () => sim.heard('bob').lines.some((l) => l.endsWith('still there?')) && sim.heard('bob').changes.some((c) => c.kind === 'deleted'));
      sim.check('the message arrived although the group was deleted on its way', sim.heard('bob').lines.some((l) => l.includes('  still there?') && l.startsWith('<')), true);
      sim.check('and bob is told the group is deleted, and is out of it', [sim.heard('bob').changes.at(-1)?.kind, await sim.rosterOf('bob', proposal.groupId)], ['deleted', undefined]);
      sim.check('only its creator could: bob, who did not make it, is refused', await sim.chat('bob').client.deleteGroup('X'.repeat(43)).then(() => 'deleted', (e: Error) => e.message), 'you are not in that group');
    },
  },
  {
    title: 'a creator who tells two members different lists: they compare at creation, find out, and both leave',
    async run(sim) {
      const id = newGroupId();
      const alice = sim.idOf('alice');
      const tag = (n: string) => groupMemberTag(alice, id, sim.idOf(n));
      const forBob = ['alice', 'bob', 'beth', 'carol'].map(tag);
      const forCarol = ['alice', 'bob', 'carol'].map(tag); // beth is left out of the list carol is given
      sim.step('alice invites bob with four in the group, and carol with three — the same id, two lists');
      const [bob0, carol0] = [sim.heard('bob').invitations.length, sim.heard('carol').invitations.length];
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_invite', id, members: forBob });
      await sim.rawSend('alice', 'carol', { v: 1, type: 'group_invite', id, members: forCarol });
      await sim.invitationSince('bob', bob0);
      await sim.invitationSince('carol', carol0);
      sim.check('each is shown an invitation it can join: every list holds only people it knows', [sim.heard('bob').invitations.at(-1)?.joinable, sim.heard('carol').invitations.at(-1)?.joinable], [true, true]);
      await sim.answer('bob', 'join', id);
      await sim.answer('carol', 'join', id);
      sim.step('alice says "created" to each, with the list it gave that one');
      await sim.rawSend('alice', 'bob', { v: 1, type: 'group_result', id, result: 'created', members: forBob });
      await sim.rawSend('alice', 'carol', { v: 1, type: 'group_result', id, result: 'created', members: forCarol });
      const found = (n: string) => sim.heard(n).checks.filter((c) => c.kind === 'mismatch' && c.group.id === id).length;
      await sim.until('bob and carol to find out', () => found('bob') > 0 && found('carol') > 0);
      sim.check('bob and carol each find the other holds another list', [found('bob'), found('carol')], [1, 1]);
      sim.check('and each is out of the group: neither has it', await Promise.all(['bob', 'carol'].map((n) => sim.rosterOf(n, id))), [undefined, undefined]);
      sim.check('their chats say so', ['bob', 'carol'].map((n) => sim.heard(n).lines.some((l) => l.includes('holds another list for the group'))), [true, true]);
      await sim.quiet();
      sim.check('beth, who is in bob\'s list and not in carol\'s, has no group either', await sim.rosterOf('beth', id), undefined);
    },
  },
  {
    title: 'a file shared with a group: encrypted once with one key for all, uploaded once — each member gets the key in a message of its own',
    async run(sim) {
      const members = ['bob', 'carol'];
      const proposal = await sim.proposeNoted('alice', members, { state: 'created', joined: members, seen: ['bob'], gone: ['carol'], tag: 'file shared' });
      await joinAll(sim, members, proposal.groupId);
      const viewOf = async (name: string) => (await sim.chat(name).client.establishedGroups()).find((g) => g.id === proposal.groupId)!;
      const ref = (await viewOf('alice')).ref;
      const bytes = new TextEncoder().encode('the plan for saturday, one line after the other.\n'.repeat(300));
      const heardFiles = (name: string) => sim.heard(name).files;
      const saved = (name: string) => heardFiles(name).at(-1)?.path;
      const same = (name: string) => { const path = saved(name); return path !== undefined && Buffer.from(readFileSync(path)).equals(Buffer.from(bytes)); };

      sim.step('carol closes her chat: the file will wait for her');
      await sim.closeChat('carol');
      sim.step('alice shares a file with the group — `> file plan.txt`, with the group chosen');
      const sent = await sim.chat('alice').writeGroupFile(ref, sim.makeFile('plan.txt', bytes), 'for saturday');
      sim.check('it went to bob and carol, one message each', [sent.receipt.sent.map((x) => x.to.name), sent.receipt.failed.length], [[await sim.nameIn('alice', 'bob'), await sim.nameIn('alice', 'carol')], 0]);
      sim.check('each member has a message of its own: the key is sent twice, the file once', new Set(sent.receipt.sent.map((x) => x.messageId)).size, 2);

      await sim.until('bob to have saved it', () => saved('bob') !== undefined);
      const bobGroup = await viewOf('bob');
      sim.check('bob is shown it as said in the group, with its text', sim.heard('bob').lines.some((l) => l.includes(`[${bobGroup.name}]  [file: plan.txt, ${bytes.length} bytes]  for saturday`)), true);
      sim.check('bob has the file, intact: decrypted with the key the message carried', same('bob'), true);
      const fileId = sent.attachment.id;
      sim.check('the file is the one alice uploaded, with the key she made: the same for everyone', heardFiles('bob').at(-1)?.file, sent.attachment);

      sim.step('bob types "> seen": alice hears, from bob, that he has the file — and only bob');
      await sim.chat('bob').seen();
      const bobName = await sim.nameIn('alice', 'bob');
      const carolName = await sim.nameIn('alice', 'carol');
      await sim.until('alice to be told bob has it', () => sim.heard('alice').lines.some((l) => l === `> ${bobName} has [file: plan.txt]`));
      await sim.quiet();
      sim.check('alice is not told carol has it: she has not', sim.heard('alice').lines.some((l) => l === `> ${carolName} has [file: plan.txt]`), false);

      sim.step('bob has it, so the server gives him no link for it again; it is kept for carol');
      const again = await sim.chat('bob').client.downloadLink(fileId).then(() => 'a link', (error: { code?: string }) => error.code);
      sim.check('bob is refused a second link', again, 'file_invalid');
      sim.step('erin is alice’s contact, but is not in the group: the file was never hers');
      const outsider = await sim.chat('erin').client.downloadLink(fileId).then(() => 'a link', (error: { code?: string }) => error.code);
      sim.check('erin is refused', outsider, 'file_invalid');

      sim.step('carol opens her chat: the key, and then the file, are there for her');
      await sim.openChat('carol');
      await sim.until('carol to have saved it', () => saved('carol') !== undefined);
      sim.check('carol has the same file, intact — with the same key as bob, from a message of her own', [same('carol'), heardFiles('carol').at(-1)?.file], [true, sent.attachment]);
      await sim.chat('carol').seen();
      await sim.until('alice to be told carol has it too', () => sim.heard('alice').lines.some((l) => l === `> ${carolName} has [file: plan.txt]`));
      const gone = await sim.chat('carol').client.downloadLink(fileId).then(() => 'a link', (error: { code?: string }) => error.code);
      sim.check('each has it: the file is gone from the server, for anyone', gone, 'file_invalid');

      sim.step('carol leaves the group; alice shares another file — it goes to bob only');
      const changes = sim.heard('alice').changes.length;
      await sim.chat('carol').client.leaveGroup((await viewOf('carol')).ref);
      await sim.until('alice to be told', () => sim.heard('alice').changes.length > changes);
      const before = heardFiles('carol').length;
      const second = await sim.chat('alice').writeGroupFile(ref, sim.makeFile('notes.txt', new TextEncoder().encode('after the dinner\n')));
      sim.check('it went to bob alone', [second.receipt.sent.map((x) => x.to.name), second.receipt.failed.length], [[bobName], 0]);
      await sim.until('bob to have it', () => heardFiles('bob').some((f) => f.file.name === 'notes.txt' && f.path !== undefined));
      await sim.quiet();
      sim.check('carol, who left, was sent no key', heardFiles('carol').length, before);
      const leaver = await sim.chat('carol').client.downloadLink(second.attachment.id).then(() => 'a link', (error: { code?: string }) => error.code);
      sim.check('and the server has no grant for her', leaver, 'file_invalid');
    },
  },
  {
    title: 'left for you: invitations waiting on the server, nobody of theirs online',
    async run(sim) {
      for (const name of ['bob', 'beth', 'carol', 'erin']) await sim.closeChat(name);
      sim.step('bob, beth, carol and erin close their chats. alice proposes two groups, and nobody is there to see them');
      const before = sim.heard('alice').statuses.length;
      await sim.proposeNoted('alice', ['bob', 'beth', 'carol']);
      await sim.proposeNoted('alice', ['erin', 'carol']);
      await sim.quiet();
      sim.check('nobody has answered: both are pending', sim.heard('alice').statuses.length, before);
      sim.step('now, as any of them (the server must stay up; a day at most):');
      sim.step('  npm run cli -- invitations bob         the first: joinable — then `join bob <id>`, and beth, and carol');
      sim.step('  npm run cli -- chat erin --to AZ       the second: erin has not met carol — her device tells alice');
      sim.step('  npm run cli -- groups alice            pending, until they do; created, when all three have joined');
    },
  },
];

/** What the creators' devices say of every group proposed, against what each should be. */
async function verify(sim: Simulation, log: Log): Promise<void> {
  sim.scene = SCENES.length + 1;
  log('\nevery group proposed, as its creator has it, and as it should be:');
  const nameWidth = Math.max(...sim.notes.map((n) => n.name.length), 5);
  log(`  scene  ${'group'.padEnd(nameWidth)}  state              seen by           joined            against                              can join (the invitee's own view)`);
  let created = 0;
  for (const note of sim.notes) {
    // read from the creator's own books: nothing needs to be connected
    const group = (await sim.crowd.newClient(sim.person(note.creator)).groups()).find((g) => g.groupId === note.id);
    const actual = {
      state: group?.state,
      invited: sim.named(group?.invited ?? []).sort(),
      cannotJoin: sim.named(group?.cannotJoin ?? []).sort(),
      declined: sim.named(group?.declined ?? []).sort(),
      unsent: sim.named(group?.unsent ?? []).sort(),
      joined: sim.named(group?.joined ?? []).sort(),
      seen: sim.named(group?.seen ?? []).sort(),
    };
    const wanted = {
      state: note.state,
      invited: [...note.invited].sort(),
      cannotJoin: [...note.cannotJoin].sort(),
      declined: [...note.declined].sort(),
      unsent: [...note.unsent].sort(),
      joined: [...note.joined].sort(),
      seen: [...note.seen].sort(),
    };
    let ok = JSON.stringify(actual) === JSON.stringify(wanted);
    // A group that is created is in every one of its members' books.
    const inGroup = note.state === 'created' ? (await Promise.all([note.creator, ...actual.invited].map(async (n) => ((await sim.rosterOf(n, note.id)) ? n : '')))).filter(Boolean) : [];
    if (note.state === 'created') {
      created++;
      // all of them, but those who left it, or were taken out, since
      ok &&= inGroup.length === actual.invited.length + 1 - (note.gone?.length ?? 0);
    }
    sim.checks.push({ scene: sim.scene, what: `group ${note.id}`, ok });
    if (!ok) sim.problems.push(`group ${group?.name ?? note.name} (scene ${note.scene}): expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}${note.state === 'created' ? `, in the group: ${inGroup.join(', ')}` : ''}`);
    // What each invitee's own device said of it when it was shown: whether it could join.
    const canJoin = actual.invited.filter((name) => sim.heard(name).invitations.find((i) => i.groupId === note.id)?.joinable);
    const against = [
      ...actual.cannotJoin.map((n) => `${n} cannot join`),
      ...actual.declined.map((n) => `${n} declined`),
      ...actual.unsent.map((n) => `${n} unsent`),
    ].join(', ');
    log(
      `  ${String(note.scene).padStart(3)}    ${(group?.name ?? note.name).padEnd(nameWidth)}  ${String(actual.state).padEnd(18)} ` +
        `${(actual.seen.join(', ') || '-').padEnd(17)} ${(actual.joined.join(', ') || '-').padEnd(17)} ${(against || '-').padEnd(36)} ${(canJoin.join(', ') || '-').padEnd(18)} ` +
        `${ok ? 'ok' : 'PROBLEM'}${note.tag === 'happy path' ? '   ◄ the happy path' : ''}`,
    );
  }
  log(`\n${created} of ${sim.notes.length} groups were created: everyone who was invited joined, and each has the group.`);
}

/**
 * Makes the ten profiles, replacing any of the same names, and plays the scenes through
 * the server at `url`. `log` gets what the command prints.
 */
export async function simulateGroups({
  url,
  profiles,
  log = () => {},
}: {
  url: string;
  profiles: Profiles;
  log?: Log;
}): Promise<GroupsResult> {
  makeProfiles(profiles, PEOPLE);
  const crowd = new Crowd(profiles, url, PEOPLE);
  const sim = new Simulation(crowd, log);
  try {
    for (const person of PEOPLE.filter((p) => p.name !== 'ivan')) await crowd.connect(person);
    for (const [a, b] of MEETINGS) await crowd.meet(sim.person(a), sim.person(b), ROOM);
    await crowd.closeAll();
    log(`${PEOPLE.length - 1} of the ${PEOPLE.length} meet in the ${ROOM}: ${MEETINGS.length} contacts. alice knows bob, beth (BB2 in her list), carol, dave, erin, frank and gina;`);
    log('bob, beth, carol and dave all know each other. erin knows alice and bob; frank only alice; gina alice and carol;');
    log('hugo bob and carol, not alice. ivan nobody. Everyone opens a chat.');
    for (const person of PEOPLE.filter((p) => p.name !== 'ivan')) await sim.openChat(person.name);

    for (const [i, scene] of SCENES.entries()) {
      sim.scene = i + 1;
      log(`\n— ${i + 1}. ${scene.title}`);
      await scene.run(sim);
    }
    await verify(sim, log);

    const failed = sim.checks.filter((c) => !c.ok).length;
    log(`\n${sim.checks.length} checks, ${sim.checks.length - failed} ok.`);
    log(sim.problems.length === 0 ? 'every group is as it must be' : sim.problems.map((p) => `PROBLEM: ${p}`).join('\n'));
    log(`profiles: ${PEOPLE.map((p) => p.name).join(', ')} — try: npm run cli -- groups alice`);
    return { people: PEOPLE, checks: sim.checks, notes: sim.notes, problems: sim.problems };
  } finally {
    await crowd.closeAll();
    rmSync(sim.work, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { replace } = simulationOptions('simulate-groups', { seeded: false });
  const { url, profiles } = await prepare('simulate-groups', PEOPLE, { replace });
  const { problems } = await simulateGroups({ url, profiles, log: console.log });
  if (problems.length) process.exit(1);
}

runAsCommand('simulate-groups.ts', main);
