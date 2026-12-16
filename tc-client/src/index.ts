// One device's connection to the backend: connect, send, receive.
// Uses the standard WebSocket interface, which exists in Node 22+, in browsers and in
// React Native, so the command-line client and the phone app share this code.
import {
  createAuthToken,
  decryptFrom,
  encryptFor,
  groupFingerprint,
  groupMemberTag,
  groupRef,
  invitationKey,
  invitationMac,
  invitationTokenId,
  newGroupId,
  newInvitationSecret,
  verifyInvitationMac,
  type Identity,
} from 'tc-crypto';
import {
  GROUP_MAX_MEMBERS,
  GROUP_MIN_MEMBERS,
  GroupInvitePayloadSchema,
  InitialsSchema,
  READ_MAX_IDS,
  type ClientAction,
  type DeviceId,
  type ErrorCode,
  type FileAttachment,
  type GroupConfirmPayload,
  type GroupId,
  type GroupRef,
  type GroupExitPayload,
  type GroupInvitePayload,
  type GroupResultPayload,
  type Initials,
  type Payload,
  type ServerEvent,
} from 'tc-protocol';
import { ContactList, MemoryContactBook, nameOf, NotAContact, type Contact, type ContactBook } from './contacts';
import {
  examineInvitation,
  GROUP_NICKNAME_MAX_LENGTH,
  GroupNicknameRefused,
  GroupRefused,
  groupKey,
  groupNameOf,
  statusOf,
  UNKNOWN_MEMBER,
  viewOfGroup,
  viewOfInvitation,
  type GroupInvitation,
  type GroupMember,
  type GroupStatus,
  type GroupView,
  type InvitationView,
} from './group';
import { memoryGroupBook, type Group, type GroupBook } from './group-book';
import { memoryInvitationBook, stateOfInvitation, type InvitationBook } from './invitation-book';
import { memoryProposalBook, type Answer, type Proposal, type ProposalBook } from './proposals';
import type { Invitation, OpenInvitation } from './invitation';
import type { Announcement, Proximity } from './proximity';
import { RecentIds, RecentMap } from './recent-ids';
import { memorySentBook, type SentBook } from './sent-book';

export * from './contacts';
export * from './file-transfer';
export * from './group';
export * from './group-book';
export * from './invitation-book';
export * from './proposals';
export * from './invitation';
export * from './proximity';
export * from './recent-ids';
export * from './stored-book';
export * from './sent-book';
export * from './when';

export interface IncomingMessage {
  id: string;
  /** Always a contact: messages from anyone else are never shown (D20). */
  from: DeviceId;
  /** What this device calls the sender: its alias, or its label (D13). */
  name: string;
  text: string;
  /**
   * A file sent with the message: its id, key and check value, to download it with
   * `downloadLink` and decrypt it — then `acknowledgeFile` (D24).
   */
  file?: FileAttachment;
  /**
   * The group it was said in (D29), if the sender said so. A context, not a permission: the
   * message reached this device because it was encrypted for it, as any is. `name` is this
   * device's own name for the group (its nickname, or its members') — only when this device is
   * in that group and the sender is in it too; without it, the group is one this device is not
   * in — it left, or it was deleted while the message waited, or it was never in it.
   */
  group?: { ref: GroupRef; name?: string };
}

/**
 * What `sendToGroup` did (D29): the message goes to each member on its own, so each can
 * have gone or not. `sent` — the backend took it, no more (D14); `failed` — not sent to them,
 * because they are not (for the backend) a contact, or the connection failed.
 */
export interface GroupSendReceipt {
  group: GroupView;
  sent: Array<{ to: GroupMember; messageId: string }>;
  failed: Array<{ to: GroupMember; reason: 'not_a_contact' | 'not_sent' }>;
}

/**
 * Where to upload a file for contacts (D22): PUT at most `size` bytes of ciphertext to
 * `url` within `expiresIn` seconds. Then send each receiver the file id, key and check in
 * a message (`send` with a file); each asks for its own link to download it.
 */
export interface UploadLink {
  fileId: string;
  to: DeviceId[];
  size: number;
  url: string;
  expiresIn: number;
}

/** Where to download a file a contact sent: GET `url` within `expiresIn` seconds. */
export interface DownloadLink {
  fileId: string;
  /** Always a contact: a file from anyone else is refused (D20). */
  from: DeviceId;
  /** What this device calls the sender: its alias, or its label (D13). */
  name: string;
  /** the most the sender could upload, in bytes */
  size: number;
  url: string;
  expiresIn: number;
}

/** Confirms the backend accepted a message. It says nothing about the receiver. */
export interface SendReceipt {
  messageId: string;
}

/**
 * A contact has seen messages this device sent them (D26). Said by their device, never
 * by the backend, which kept it without being able to read it — perhaps for days, if
 * this device was away.
 */
export interface ReadReceipt {
  /** Always a contact, and always the one the messages were sent to. */
  from: DeviceId;
  /** What this device calls them: its alias, or its label (D13). */
  name: string;
  /**
   * Messages this device sent to `from`: each by its id, as `send` gave it, and when it
   * was sent (epoch seconds, this device's clock). Each reported once by a client.
   */
  messages: ReadMessage[];
}

export interface ReadMessage {
  id: string;
  sentAt: number;
}

/**
 * A contact has downloaded files this device sent them (D26) — said by their device, in a
 * receipt of their own, for the messages that carried the files to them. A file sent to
 * several comes back as one of these per receiver, as each has it.
 */
export interface DownloadReceipt {
  /** Always a contact, and always the one these messages were sent to. */
  from: DeviceId;
  /** What this device calls them: its alias, or its label (D13). */
  name: string;
  /** The messages that carried the files: each by its id, with its file's, and when it was sent. */
  files: DownloadedFile[];
}

export interface DownloadedFile {
  /** the message that carried the file to `from` */
  id: string;
  /** the file: the same for everyone it was sent to */
  fileId: string;
  sentAt: number;
}

/**
 * What `createGroup` did (D28). The group is only proposed: it is a group for a person once
 * they join, which is theirs to say, on their own device.
 */
export interface GroupProposal {
  groupId: GroupId;
  /** Everyone's names on this device, itself first: `AZ - BB - CD` (D28). */
  name: string;
  /** Invitations the backend accepted, one each — as it says of any message, no more (D14). */
  invited: GroupMember[];
  /**
   * Invitations the backend refused, for `not_a_contact` (D19): it does not have them as
   * contacts of this device. They were not sent; the others were.
   */
  refused: GroupMember[];
}

/**
 * What a contact ending did to the groups this device shares with them (D28, D21): the ones
 * this device left, and — when it made the group — the ones it took them out of. Each as it
 * was, with its members as this device called them.
 */
export interface ContactRemoval {
  left: GroupView[];
  removed: GroupView[];
}

/**
 * What `onGroupChange` is told (D28): a member `left` — they removed someone they share the
 * group with — or was `removed` by the group's creator; or this device was `taken_out` — the
 * group's creator removed it. Also (D29) the group was `deleted` by its creator — this device is out
 * of it; or a member's check of the group at its creation came: `verified` — it holds the same
 * list as this device — or `mismatch` — it does not, and this device left the group, as they did:
 * the creator gave them different lists. The group as it is now, or as it was if this device is out of it.
 */
export interface GroupChange {
  kind: 'left' | 'removed' | 'taken_out' | 'deleted' | 'verified' | 'mismatch';
  group: GroupView;
  /** Who left, or was taken out, or whose check it was: never this device. */
  member?: GroupMember;
}

/**
 * What `onGroupStatus` is told of a group this device proposed (D28): someone `cannot_join`
 * it or `declined` — final, all or nothing — or their person has `seen` the invitation, or
 * someone `joined` it; and when the last one has, it is `created`.
 */
export type GroupStatusEvent = 'cannot_join' | 'seen' | 'joined' | 'declined' | 'created';

export class ServerError extends Error {
  constructor(readonly code: ErrorCode) {
    super(`server error: ${code}`);
  }
}

/**
 * How many message ids a client remembers, to show each message once. Far more than can
 * arrive twice in practice: a repeat comes within one connection or on the next.
 */
export const REMEMBERED_IDS = 1000;

/** How long a creator waits, once a group is settled, before telling its invitees how it ended. */
export const SETTLE_DELAY_MS = 100;

/** How long a request waits for its answer before it is given up. */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * What a sync did. `refused`: the backend's list had none of this device's contacts, and
 * there were several — nothing was dropped, because one wrong answer must not empty a
 * list that only meeting again can rebuild (D21).
 */
export type SyncOutcome = 'synced' | 'refused';

/** Events that answer one frame this client sent. */
type Reply = Extract<
  ServerEvent,
  {
    type: 'sent' | 'invited' | 'accepted' | 'removed' | 'contacts' | 'upload_link' | 'download_link' | 'file_acked';
  }
>;

/** Call `init()` from tc-crypto before using this. */
export class TcClient {
  private socket?: WebSocket;
  // Requests waiting for their answer. An answer goes to the oldest request expecting
  // that kind of answer: the backend may answer two frames in either order (on AWS each
  // frame is handled on its own), so the order sent is not relied on across kinds.
  private pending: Array<{
    expects: Reply['type'];
    resolve(reply: Reply): void;
    reject(error: Error): void;
  }> = [];
  // Answers still owed to requests that were given up: ignored if they ever come.
  private abandoned = new Map<Reply['type'], number>();
  // Inviters whose invitation this device is accepting right now: the backend may list
  // them before this device has added them.
  private accepting = new Set<DeviceId>();
  private messageListeners: Array<(message: IncomingMessage) => void> = [];
  private readListeners: Array<(receipt: ReadReceipt) => void> = [];
  private downloadListeners: Array<(receipt: DownloadReceipt) => void> = [];
  private groupInviteListeners: Array<(invitation: GroupInvitation) => void> = [];
  private groupStatusListeners: Array<(status: GroupStatus, from: GroupMember, what: GroupStatusEvent) => void> = [];
  private groupResultListeners: Array<(invitation: InvitationView, result: 'created' | 'cancelled') => void> = [];
  private groupChangeListeners: Array<(change: GroupChange) => void> = [];
  // Contacts this client is removing right now: the `contact_removed` that comes back for them
  // is its own, and `removeContact` does what follows.
  private removing = new Set<DeviceId>();
  private inviteeListeners: Array<(invitee: Contact) => void> = [];
  private readonly contacts: ContactList;
  private forgedInviteeListeners: Array<() => void> = [];
  private contactRemovedListeners: Array<(deviceId: DeviceId) => void> = [];
  // Contacts added while a sync is waiting for its answer: the answer may predate them,
  // and must not make this device drop them.
  private syncs = 0;
  private addedDuringSync = new Set<DeviceId>();
  // Events are handled one at a time, in the order they came: looking up the contact
  // book takes a moment, and a message must not be checked before the acceptance that
  // added its sender has been.
  private events: Promise<void> = Promise.resolve();
  // The keys of invitations this client is showing, by token id, until they are
  // accepted, closed or expire; and what is being announced for each. Only here, in
  // memory: never sent, never stored.
  private openInvitations = new Map<string, { key: string; forgetAt: number; announcement: Announcement }>();
  private closeListeners: Array<() => void> = [];
  // What a group sends on its own (D28), on its way: answers to invitations, and how a group
  // ended. Closing waits for them, or an app closed a moment after it shows an invitation —
  // or after the last person joined — would leave the others waiting. Never awaited inside
  // the handling of an event: their own replies are events that queue has to handle.
  private background = new Set<Promise<unknown>>();
  // How a group ended is sent one group at a time.
  private settling: Promise<unknown> = Promise.resolve();
  // A message sent while we are connecting can arrive twice: live, and in the answer
  // to `fetch`. Listeners see each message once. Only the most recent ids are kept, so
  // this does not grow for as long as the app runs.
  private delivered = new RecentIds(REMEMBERED_IDS);
  // Ids acknowledged on the current connection. A message that comes again on a later
  // connection was not deleted — the acknowledgement was lost — so it is acknowledged again.
  private acknowledged = new Set<string>();
  // Read receipts (D26): what this client received, and from whom, until the app says it
  // was read — in memory, the most recent only. What this device sent, and to whom, is in
  // the SentBook it was given, which outlives this object: a receipt may come days later.
  private unreadFrom = new RecentMap<DeviceId>(REMEMBERED_IDS);
  // Likewise the messages received with a file, and from whom, until the app says the file
  // was downloaded (`markDownloaded`).
  private undownloadedFrom = new RecentMap<DeviceId>(REMEMBERED_IDS);
  // Likewise the group invitations received, and from whom, until the app says the person
  // saw them (`markInvitationSeen`, D28).
  private unseenInvitationsFrom = new RecentMap<DeviceId>(REMEMBERED_IDS);
  // `send` frames go one at a time, each waiting for its `sent`: the answer carries only
  // an id, and two answers crossing — frames are handled independently on the backend —
  // would give each message the other's id, and a receipt the wrong line to mark.
  private sending: Promise<unknown> = Promise.resolve();

  /**
   * @param contacts who this device trusts: the only keys it encrypts to and shows
   *   messages from, filled only by exchanges in person (D20). The default is empty and
   *   forgotten with this object.
   * @param sent what this device sent, and to whom: the only messages a read receipt is
   *   believed for (D26). Give every client of a device the same one, kept across
   *   restarts, for receipts that come later. The default is forgotten with this object.
   * @param proposals the groups this device proposed, and what their invitees answered
   *   (D28): the only answers believed. Kept across restarts too — an answer may take a day.
   * @param invitations the group invitations this device holds, until answered or a day old
   *   (D28): kept, because the backend forgot them when they were acknowledged.
   * @param groupBook the groups this device is in: those that were created (D28).
   */
  constructor(
    private readonly identity: Identity,
    private readonly url: string,
    contacts: ContactBook = new MemoryContactBook(),
    private readonly sent: SentBook = memorySentBook(),
    private readonly proposals: ProposalBook = memoryProposalBook(),
    private readonly invitationBook: InvitationBook = memoryInvitationBook(groupKey),
    private readonly groupBook: GroupBook = memoryGroupBook(groupKey),
  ) {
    this.contacts = new ContactList(contacts);
  }

  private ownName = 'You';

  /**
   * How this device's person appears in the names of their groups (D28): their own
   * initials, as everyone else has them. Set it once, before creating a group or reading
   * an invitation; until then they are "You".
   */
  setOwnInitials(initials: Initials): void {
    this.ownName = InitialsSchema.parse(initials);
  }

  get connected(): boolean {
    return this.socket?.readyState === 1; // WebSocket.OPEN
  }

  /** Rejects if the server is unreachable or refuses the connection. */
  connect(): Promise<void> {
    const token = createAuthToken(this.identity, Math.floor(Date.now() / 1000));
    const socket = new WebSocket(`${this.url.replace(/\/+$/, '')}/?auth=${token}`);
    this.socket = socket;
    this.acknowledged.clear();
    return new Promise((resolve, reject) => {
      let opened = false;
      socket.onopen = () => {
        opened = true;
        // Ask for whatever arrived while this device was offline.
        socket.send(JSON.stringify({ action: 'fetch' } satisfies ClientAction));
        resolve();
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        const parsed = JSON.parse(event.data) as ServerEvent;
        // A failure handling one event (say, the contact book cannot be written) must not
        // stop the ones after it.
        this.events = this.events.then(() => this.handle(parsed)).catch(() => {});
      };
      socket.onerror = () => {
        if (!opened) reject(new Error('could not connect'));
      };
      socket.onclose = () => {
        if (!opened) reject(new Error('could not connect'));
        for (const waiting of this.pending.splice(0)) waiting.reject(new Error('connection closed'));
        if (opened) for (const listener of this.closeListeners) listener();
      };
    });
  }

  onMessage(listener: (message: IncomingMessage) => void): void {
    this.messageListeners.push(listener);
  }

  /**
   * Called when a contact's device says it has seen messages this device sent them
   * (D26). Only for ids the SentBook has as sent to that very contact, each once: the
   * record goes with the first receipt that names it. Anything else in a receipt — ids
   * never sent, sent to someone else, already reported, receipts' own ids — is ignored.
   * However long after: a receipt waits for this device on the backend.
   *
   * Register it before `connect()`. A client without one leaves receipts on the backend,
   * for one that has — as it does messages without `onMessage`.
   */
  onRead(listener: (receipt: ReadReceipt) => void): void {
    this.readListeners.push(listener);
  }

  /**
   * Called when a contact's device says it has downloaded files this device sent them
   * (D26) — by the messages that carried them, the same way as `onRead`: only for ids the
   * SentBook has as sent to that very contact with a file, each once. A file sent to
   * several is reported once per receiver, as each has it.
   *
   * A client with either `onRead` or `onDownloaded` takes every receipt from the backend;
   * one with neither leaves them there.
   */
  onDownloaded(listener: (receipt: DownloadReceipt) => void): void {
    this.downloadListeners.push(listener);
  }

  /**
   * Called when a contact asks this device to join a group (D28): who, which group, who else
   * is in it that this device knows, and whether it can join — only if it has met everyone.
   * That is decided here, from this device's own contact book, and nowhere else: the
   * backend is not asked, and is not told that a group exists.
   *
   * Like a message, acknowledged once handed to the app (D9), and left on the backend if no
   * one is listening. An invitation from someone who is not a contact is not shown.
   */
  onGroupInvite(listener: (invitation: GroupInvitation) => void): void {
    this.groupInviteListeners.push(listener);
  }

  /**
   * Called when an invitee tells this device something of a group it proposed (D28): the
   * group as it stands, who said it, and what (`GroupStatusEvent`).
   * - `cannot_join`: said automatically by the invitee's device, after it looked at its own
   *   contacts: it has not met everyone else in the group — all or nothing, so the group is
   *   `cannot_be_created`. It is not said who it has not met.
   * - `seen`: the invitee's person has seen the invitation — an invitation receipt, the
   *   third kind after read and downloaded (D26): said when the person said so, and
   *   believed only for an invitation this device recorded sending to that very invitee,
   *   once. Not that they will join.
   *
   * Only for a proposal recorded here, from someone recorded as invited to it, once; any
   * other answer is ignored. Register it before `connect()`: a client with no listener
   * leaves answers on the backend, for one that has, as it does messages without `onMessage`.
   */
  onGroupStatus(listener: (status: GroupStatus, from: GroupMember, what: GroupStatusEvent) => void): void {
    this.groupStatusListeners.push(listener);
  }

  /**
   * The groups this device has proposed and that are still remembered, oldest first: each
   * pending until an answer settles it, for a day at most (D28). Answers that came while
   * this device was away arrive when it connects, so call it after `connect()` has settled
   * (`syncContacts()` is a round trip that does).
   */
  async groups(): Promise<GroupStatus[]> {
    const contacts = await this.contacts.list();
    const now = Math.floor(Date.now() / 1000);
    return (await this.proposals.list()).map((proposal) => statusOf(proposal, this.ownName, contacts, now));
  }

  /** Called when an established connection ends, whoever ended it. */
  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  /**
   * Encrypts for `to` and sends. Only to a contact in this device's contact book: anyone
   * else is refused with `NotAContact` before anything is encrypted or sent (D20). The
   * backend refuses non-contacts too (`ServerError('not_a_contact')`, D19), but this
   * check does not depend on the backend being honest.
   *
   * With `file`, the message carries a file already uploaded — its id, key and check
   * value — encrypted with the text, so only `to` can read them (D24). With `group`, it says it
   * was said in that group (D29): to one member, as `sendToGroup` does for all of them.
   */
  async send(to: DeviceId, text: string, file?: FileAttachment, group?: GroupRef): Promise<SendReceipt> {
    return this.sendMessage(to, text, file, group);
  }

  private async sendMessage(to: DeviceId, text: string, file?: FileAttachment, group?: GroupRef): Promise<SendReceipt> {
    if (!(await this.contacts.get(to))) throw new NotAContact(to);
    const sentAt = Math.floor(Date.now() / 1000);
    // Recorded as the answer is handled, before any later event: a receipt is believed
    // only for a message recorded as sent to the one it comes from (D26). Only messages
    // are recorded — never receipts — so there is no receipt for a receipt.
    let recorded: Promise<void> = Promise.resolve();
    const reply = await this.sendInOrder(to, { v: 1, text, ...(file && { file }), ...(group && { group }) }, {
      onSent: (sent) => {
        recorded = this.sent.put({ id: sent.messageId, to, sentAt, ...(file && { fileId: file.id }) });
      },
    });
    // The message is sent either way: if it could not be recorded, its receipt is ignored.
    await recorded.catch(() => {});
    return { messageId: reply.messageId };
  }

  /**
   * Says `text` to everyone else in the group `ref` (D29): one ordinary message to each member,
   * encrypted for each, and each carrying the group's ref, so that a member shows it as said in
   * that group. Nothing is checked of the group again: it was, once, when it was created. The
   * backend sees messages to several contacts, as ever, and nothing of a group.
   *
   * Each member is its own send, so each can fail on its own (`GroupSendReceipt.failed`); with
   * `file`, one already uploaded for all of them (`uploadLink` with every member). Rejects with
   * `GroupRefused` if this device is not in that group.
   */
  async sendToGroup(
    ref: GroupRef,
    text: string,
    file?: FileAttachment,
    /** Members to leave out, and say so: those a file was not uploaded for (`groupUploadLink`). */
    options: { skip?: DeviceId[] } = {},
  ): Promise<GroupSendReceipt> {
    const { group, view } = await this.groupByRef(ref);
    const contacts = await this.contacts.list();
    const receipt: GroupSendReceipt = { group: view, sent: [], failed: [] };
    for (const deviceId of group.roster.filter((d) => d !== this.identity.deviceId)) {
      const contact = contacts.find((c) => c.deviceId === deviceId);
      const to = { deviceId, name: contact ? nameOf(contact) : UNKNOWN_MEMBER };
      if (options.skip?.includes(deviceId)) {
        receipt.failed.push({ to, reason: 'not_a_contact' });
        continue;
      }
      try {
        receipt.sent.push({ to, messageId: (await this.sendMessage(deviceId, text, file, ref)).messageId });
      } catch (error) {
        const refused = error instanceof NotAContact || (error instanceof ServerError && error.code === 'not_a_contact');
        receipt.failed.push({ to, reason: refused ? 'not_a_contact' : 'not_sent' });
      }
    }
    return receipt;
  }

  /**
   * The link to upload a file of `size` bytes for everyone else in the group `ref` — **one upload, and
   * one key for all of them** (D23, D24, D29): the file is encrypted once; the key goes to each member
   * in a message of its own, encrypted for that member (`sendToGroup` with the file), and each member
   * has a grant of its own to download it. Nobody is encrypted for separately: the file is not.
   *
   * The backend refuses a link for everyone if any one is not a contact of this device *as it knows it*
   * (D19) — for a group, that would be one member blocking the file for all. So if it does, this device
   * asks the backend whom it does have (`backendContacts`) and asks again for those; the others are
   * `skipped`, and are told so by `sendToGroup` (`failed`, `not_a_contact`). Rejects with `GroupRefused`
   * if this device is not in the group, or is left with nobody to send to.
   */
  async groupUploadLink(ref: GroupRef, size: number): Promise<{ link: UploadLink; receivers: GroupMember[]; skipped: GroupMember[] }> {
    const { group } = await this.groupByRef(ref);
    const contacts = await this.contacts.list();
    const members = group.roster
      .filter((d) => d !== this.identity.deviceId)
      .map((deviceId): GroupMember => {
        const contact = contacts.find((c) => c.deviceId === deviceId);
        return { deviceId, name: contact ? nameOf(contact) : UNKNOWN_MEMBER };
      });
    // A member this device has not met in person is never written to (D20).
    let receivers = members.filter((m) => contacts.some((c) => c.deviceId === m.deviceId));
    if (receivers.length === 0) throw new GroupRefused('there is nobody in that group to send to');
    try {
      const link = await this.uploadLink(receivers.map((m) => m.deviceId), size);
      return { link, receivers, skipped: members.filter((m) => !receivers.includes(m)) };
    } catch (error) {
      if (!(error instanceof ServerError && error.code === 'not_a_contact')) throw error;
    }
    const known = await this.backendContacts();
    receivers = receivers.filter((m) => known.has(m.deviceId));
    if (receivers.length === 0) throw new GroupRefused('the server has none of that group as your contacts: meet and add each other again');
    const link = await this.uploadLink(receivers.map((m) => m.deviceId), size);
    return { link, receivers, skipped: members.filter((m) => !receivers.includes(m)) };
  }

  /**
   * Who the backend has as this device's contacts. Only for asking it about a group: what a device
   * believes of its contacts is its own book (D20), and the answer is never used to add one.
   */
  async backendContacts(): Promise<Set<DeviceId>> {
    return new Set((await this.request({ action: 'contacts' }, 'contacts')).contacts);
  }

  /**
   * Gives the group `ref` a nickname, or takes it away (`undefined`) — on this device, and
   * nowhere else (D29): it is kept in this device's own group book and never sent — not to the
   * other members, not to the backend. A group is named by its members without one. Rejects with
   * `GroupNicknameRefused` if it is blank, longer than `GROUP_NICKNAME_MAX_LENGTH`, or already
   * the name another group of this device has; with `GroupRefused` if this device is not in it.
   */
  async setGroupNickname(ref: GroupRef, nickname: string | undefined): Promise<GroupView> {
    const { group } = await this.groupByRef(ref);
    const trimmed = nickname?.trim();
    if (nickname !== undefined) {
      if (!trimmed) throw new GroupNicknameRefused('a nickname cannot be blank');
      if (trimmed.length > GROUP_NICKNAME_MAX_LENGTH) {
        throw new GroupNicknameRefused(`a nickname is ${GROUP_NICKNAME_MAX_LENGTH} characters at most`);
      }
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new GroupNicknameRefused('a nickname cannot have control characters');
      const contacts = await this.contacts.list();
      const taken = (await this.groupBook.list())
        .filter((g) => g.ref !== ref)
        .flatMap((g) => {
          const v = viewOfGroup(g, this.identity.deviceId, this.ownName, contacts);
          return [v.name, v.membersName];
        });
      if (taken.includes(trimmed)) throw new GroupNicknameRefused('another group here already has that name');
    }
    await this.groupBook.setNickname(group.ref, trimmed);
    return (await this.groupByRef(ref)).view;
  }

  /**
   * This device leaves the group `ref` (D29): it is out of its book, and each other member is
   * told — `group_exit`, as when a member removes a contact (D28) — and takes this device out
   * of its list. Anyone may leave, the creator too (the group stays, and no longer says who made
   * it). Messages from members still waiting for this device arrive all the same, said in a
   * group it is no longer in. A member that cannot be told — not connected — is not, later: it
   * keeps this device in its list until it learns otherwise (D28). Resolves the group as it was.
   */
  async leaveGroup(ref: GroupRef): Promise<GroupView> {
    const { group, view } = await this.groupByRef(ref);
    await this.groupBook.remove(group.ref);
    await this.tellMembers(group, { v: 1, type: 'group_exit', id: group.id });
    return view;
  }

  /**
   * The creator deletes the group `ref`, for everyone (D29): out of its book, and each member is
   * told, and is out of it too. Only its creator can; anyone else can `leaveGroup`. A group is
   * not changed, so to have another, make one again (`createGroup`), which every member checks
   * afresh. Messages still waiting when it was deleted are delivered all the same.
   */
  async deleteGroup(ref: GroupRef): Promise<GroupView> {
    const { group, view } = await this.groupByRef(ref);
    if (group.creator !== this.identity.deviceId) {
      throw new GroupRefused('only the person who made a group can delete it for everyone; you can leave it');
    }
    await this.groupBook.remove(group.ref);
    await this.tellMembers(group, { v: 1, type: 'group_exit', id: group.id, deleted: true });
    return view;
  }

  private async groupByRef(ref: GroupRef): Promise<{ group: Group; view: GroupView }> {
    const group = (await this.groupBook.list()).find((g) => g.ref === ref);
    if (!group) throw new GroupRefused('you are not in that group');
    return { group, view: viewOfGroup(group, this.identity.deviceId, this.ownName, await this.contacts.list()) };
  }

  /** Tells everyone else in `group` something: each on its own, and those who cannot be told are not. */
  private async tellMembers(group: Group, payload: Payload): Promise<void> {
    for (const to of group.roster.filter((d) => d !== this.identity.deviceId)) {
      await this.sendInOrder(to, payload).catch(() => {});
    }
  }

  /**
   * Proposes a group to `members`, all contacts in this device's book, and sends each an
   * invitation to join (D28): an ordinary encrypted message, naming everyone — this device
   * too — by tag, so that it introduces nobody to anybody. A group has no name to give: its
   * members see everyone's initials, or the nicknames they gave, joined by " - ".
   *
   * A group is this device and at least two others (`GROUP_MIN_MEMBERS`), and can only be
   * made of people who met each other. This device can see only that it has met each of
   * them, and checks that first: anyone it has not (`NotAContact`), a list with fewer than
   * two, too many, or this device or someone twice (`GroupRefused`) — and nothing is sent.
   * That the members have met each other is for each of them to check, with its own
   * contacts; this device is not told and cannot ask, and the backend is not asked: see
   * `examineInvitation`.
   *
   * Rejects with the connection's error if it fails part way: some invitations may then
   * have been sent, and expire within a day like any message.
   */
  async createGroup(members: DeviceId[]): Promise<GroupProposal> {
    const invitees = [...new Set(members)];
    if (invitees.length !== members.length) throw new GroupRefused('someone is in the list twice');
    if (invitees.includes(this.identity.deviceId)) throw new GroupRefused('you are in your own group already');
    if (invitees.length + 1 < GROUP_MIN_MEMBERS) {
      throw new GroupRefused(`a group is at least ${GROUP_MIN_MEMBERS} people, you included: invite at least ${GROUP_MIN_MEMBERS - 1}`);
    }
    if (invitees.length + 1 > GROUP_MAX_MEMBERS) {
      throw new GroupRefused(`a group is at most ${GROUP_MAX_MEMBERS} people, you included`);
    }

    // Only people met in person (D20): all of them, before the first invitation goes.
    const asked: Contact[] = [];
    for (const deviceId of invitees) {
      const contact = await this.contacts.get(deviceId);
      if (!contact) throw new NotAContact(deviceId);
      asked.push(contact);
    }

    const id = newGroupId();
    const creator = this.identity.deviceId;
    const payload = GroupInvitePayloadSchema.parse({
      v: 1,
      type: 'group_invite',
      id,
      members: [creator, ...invitees].map((deviceId) => groupMemberTag(creator, id, deviceId)),
    });

    // Pending from the first invitation: an invitee may answer before the last one is sent.
    // Answers are believed only for what is recorded here (D28).
    await this.proposals.put({
      id,
      createdAt: Math.floor(Date.now() / 1000),
      invitees,
      cannotJoin: [],
      seen: [],
      joined: [],
      declined: [],
      unsent: [],
      told: [],
      failed: false,
      created: false,
    });
    const proposal: GroupProposal = {
      groupId: id,
      name: groupNameOf([this.ownName, ...asked.map(nameOf)]),
      invited: [],
      refused: [],
    };
    const sentAt = Math.floor(Date.now() / 1000);
    for (const [at, contact] of asked.entries()) {
      const member = { deviceId: contact.deviceId, name: nameOf(contact) };
      try {
        // The same invitation to everyone, encrypted for each — cheap, like any message
        // (D28). Recorded as sent, as a message is, for the receipt that says it was seen:
        // believed only for this message, to this person, once (D26). Never as read.
        let recorded: Promise<void> = Promise.resolve();
        await this.sendInOrder(contact.deviceId, payload, {
          onSent: (sent) => {
            recorded = this.sent.put({ id: sent.messageId, to: contact.deviceId, sentAt, groupId: id });
          },
        });
        // Sent either way: if it could not be recorded, its receipt is ignored.
        await recorded.catch(() => {});
        proposal.invited.push(member);
      } catch (error) {
        if (!(error instanceof ServerError && error.code === 'not_a_contact')) {
          // Failed part way: those not yet asked never will be, so the group cannot be
          // created, and those already asked are told. This one may have gone.
          for (const later of asked.slice(at + 1)) await this.proposals.markUnsent(id, later.deviceId);
          this.inBackground(this.settleGroups());
          throw error;
        }
        // The backend will not carry it: that person is never asked, so the group cannot
        // be created — and those already asked are told so, below.
        proposal.refused.push(member);
        await this.proposals.markUnsent(id, contact.deviceId);
      }
    }
    await this.settleGroups();
    return proposal;
  }

  /**
   * Called when the people in a group this device is in change (D28): a member `left` — they
   * removed a contact they share the group with (D21) — or was `removed`, by the group's
   * creator; or this device was `taken_out`, by its creator. The group as it is now, or as it was
   * if this device is out of it; and who, unless it was this device.
   *
   * Believed only from a member of that group, and a removal only from its creator. Register it
   * before `connect()`: a client with no listener leaves it on the backend, as it does any
   * message it has no one to give to. An app keeps its own list of groups right with it: the
   * change is in the book already.
   */
  onGroupChange(listener: (change: GroupChange) => void): void {
    this.groupChangeListeners.push(listener);
  }

  /**
   * Called when a group this device was invited to ends (D28), said by its creator's
   * device: `created` — everyone joined, and this device is in the group now — or
   * `cancelled` — it cannot be created: someone could not join, or declined, or was never
   * asked, or stopped being a contact. The invitation, as it now is, comes with it.
   *
   * Believed only from the creator of an invitation this device holds, once; `created` only
   * if this device joined, and only with the list it joined. Register it before `connect()`:
   * a client with no listener leaves it on the backend, as it does any message it has no one
   * to give to.
   */
  onGroupResult(listener: (invitation: InvitationView, result: 'created' | 'cancelled') => void): void {
    this.groupResultListeners.push(listener);
  }

  /**
   * The group invitations this device holds, oldest first (D28): the ones it can answer —
   * `invited` — and what came of the others. Named and joinable as this device's contacts
   * make them now. The creator of each is a contact: one who stopped being is gone (D21).
   * They are kept until a day old, since the backend forgot them when they arrived.
   */
  async invitations(): Promise<InvitationView[]> {
    const contacts = await this.contacts.list();
    const now = Math.floor(Date.now() / 1000);
    return (await this.invitationBook.list()).flatMap((stored) => {
      const view = viewOfInvitation(stored, this.identity.deviceId, this.ownName, contacts, now);
      return view ? [view] : [];
    });
  }

  /** The groups this device is in (D28), oldest first: those that were created, named by their members. */
  async establishedGroups(): Promise<GroupView[]> {
    const contacts = await this.contacts.list();
    return (await this.groupBook.list()).map((group) => viewOfGroup(group, this.identity.deviceId, this.ownName, contacts));
  }

  /**
   * Says yes to the invitation `id` from `creator` (D28). Only to one this device holds, that
   * is still waiting for an answer, from a creator that is still a contact, and that this
   * device can still join — it has met everyone in it, as its contacts are now. Otherwise
   * `GroupRefused`, or `NotAContact` if `creator` is not one, and nothing is sent.
   *
   * One answer, once: it is claimed before it is sent, and given back if it could not be
   * (not connected), so that two at once cannot both go. The group is created when every
   * invitee has joined; this device is told by its creator — `onGroupResult`.
   */
  async join(creator: DeviceId, id: GroupId): Promise<InvitationView> {
    return this.answerInvitation(creator, id, 'join');
  }

  /**
   * Says no to the invitation `id` from `creator` (D28): a choice, which the creator is told
   * as one — all or nothing, the group then cannot be created. The same conditions as
   * `join`, but for being able to join: one can say no to a group it could not join.
   */
  async decline(creator: DeviceId, id: GroupId): Promise<InvitationView> {
    return this.answerInvitation(creator, id, 'decline');
  }

  private async answerInvitation(creator: DeviceId, id: GroupId, answer: 'join' | 'decline'): Promise<InvitationView> {
    if (!(await this.contacts.get(creator))) throw new NotAContact(creator);
    const contacts = await this.contacts.list();
    const now = Math.floor(Date.now() / 1000);
    const stored = await this.invitationBook.get(creator, id);
    const view = stored && viewOfInvitation(stored, this.identity.deviceId, this.ownName, contacts, now);
    if (!view) throw new GroupRefused('no such invitation');
    if (view.state !== 'invited') throw new GroupRefused(`that invitation is not waiting for an answer: it is ${view.state.replace('_', ' ')}`);
    if (answer === 'join' && !view.joinable) throw new GroupRefused('you have not met everyone in that group, so you cannot join it');
    // Claimed first: a second answer, at once, finds it taken.
    const claimed = await this.invitationBook.move(creator, id, ['invited'], answer === 'join' ? 'joined' : 'declined');
    if (!claimed) throw new GroupRefused('that invitation was answered just now');
    try {
      await this.sendInOrder(creator, { v: 1, type: 'group_answer', id, answer });
    } catch (error) {
      await this.invitationBook.move(creator, id, ['joined', 'declined'], 'invited'); // not sent: still to answer
      throw error;
    }
    return { ...view, state: claimed.status };
  }

  /**
   * Tells the invitees of the groups this device proposed how each ended, if it has (D28):
   * `created` to all of them, or `cancelled` to those who do not know — so that nobody who
   * joined is left waiting. Done by itself whenever an answer settles a group, and when a
   * group cannot be created; call it after connecting, for what could not be sent before.
   * Each invitee is told once: the backend taking the message is what is recorded. One who
   * is no longer a contact is not told.
   */
  settleGroups(): Promise<void> {
    const run = this.settling.then(() => this.settleNow());
    this.settling = run.catch(() => {});
    return run;
  }

  private async settleNow(): Promise<void> {
    const contacts = await this.contacts.list();
    const creator = this.identity.deviceId;
    for (const proposal of await this.proposals.list()) {
      if (!proposal.created && !proposal.failed) continue;
      if (proposal.created) await this.establish(proposal);
      if (!this.connected) continue;
      for (const deviceId of proposal.invitees) {
        // As it is now, for each: an answer may have come since — those who said they cannot
        // join, or declined, or were never asked, know already, and are not told.
        const now = await this.proposals.get(proposal.id);
        if (!now) break;
        const known = [...now.told, ...now.cannotJoin, ...now.declined, ...now.unsent];
        if (known.includes(deviceId) || !contacts.some((c) => c.deviceId === deviceId)) continue;
        const payload: Payload = proposal.created
          ? {
              v: 1,
              type: 'group_result',
              id: proposal.id,
              result: 'created',
              members: [creator, ...proposal.invitees].map((d) => groupMemberTag(creator, proposal.id, d)),
            }
          : { v: 1, type: 'group_result', id: proposal.id, result: 'cancelled' };
        try {
          await this.sendInOrder(deviceId, payload);
        } catch (error) {
          if (!(error instanceof ServerError && error.code === 'not_a_contact')) break; // not connected, say: later
        }
        await this.proposals.markTold(proposal.id, deviceId);
      }
    }
    await this.announceGroups(contacts);
  }

  /**
   * The check of a group, once, when it is created (D29): this device tells every other member
   * the fingerprint of the list it accepted, and they tell it theirs. The creator could give each
   * invitee a different list; the members, who have all met, are the ones who can see it. Until
   * every member was told, each time this is called it tries again — a member that hears twice
   * checks twice, which changes nothing.
   */
  private async announceGroups(contacts: Contact[]): Promise<void> {
    const me = this.identity.deviceId;
    for (const group of await this.groupBook.list()) {
      if (group.announced || !group.fingerprint) continue;
      let told = true;
      for (const to of group.roster.filter((d) => d !== me && contacts.some((c) => c.deviceId === d))) {
        if (!this.connected) {
          told = false;
          break;
        }
        try {
          await this.sendInOrder(to, { v: 1, type: 'group_confirm', group: group.ref, fingerprint: group.fingerprint });
        } catch (error) {
          if (!(error instanceof ServerError && error.code === 'not_a_contact')) {
            told = false;
            break;
          }
        }
      }
      if (told) await this.groupBook.markAnnounced(group.ref);
    }
  }

  /** The group a proposal became: this device's own record of it, once. */
  private async establish(proposal: Proposal): Promise<void> {
    // With too few left, the group is gone already: contacts ended, one by one (D21, D28).
    if (proposal.invitees.length < 2) return;
    // Once: a group its creator left or deleted is not made again by the next settling (D29).
    if (proposal.established) return;
    await this.groupBook.add({
      id: proposal.id,
      creator: this.identity.deviceId,
      createdAt: Math.floor(Date.now() / 1000),
      roster: [this.identity.deviceId, ...proposal.invitees],
      // The list it gave each invitee — the same one — as it stands now (D29).
      fingerprint: groupFingerprint(
        this.identity.deviceId,
        proposal.id,
        [this.identity.deviceId, ...proposal.invitees].map((d) => groupMemberTag(this.identity.deviceId, proposal.id, d)),
      ),
    });
    await this.proposals.markEstablished(proposal.id);
  }

  private inBackground(work: Promise<unknown>): void {
    const tracked: Promise<unknown> = work.catch(() => {}).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /**
   * Tells `from` that the person has seen these messages it sent (D26): a read receipt,
   * encrypted for `from` alone, sent `lasting` — the backend keeps it until `from` has it,
   * however long `from` is away. The backend cannot read it. When is up to the app: the
   * phone, once the message is actually on screen; the CLI, when the person types
   * `> seen` — or as it prints, with `--with-receipt`.
   *
   * Only messages this client received from `from` are reported, each once; any other id
   * is ignored, and if none is left nothing is sent. Rejects with `NotAContact` if `from`
   * is no longer a contact. If it fails otherwise — not connected, say — those not sent
   * can be reported again by a later call.
   */
  async markRead(from: DeviceId, messageIds: string[]): Promise<void> {
    await this.sendReceipt('read', this.unreadFrom, from, messageIds);
  }

  /**
   * Tells `from` that the person has downloaded the files these messages from it carried
   * (D26): a file receipt, sent like a read receipt — encrypted by this device for `from`
   * alone, `lasting`. It names the messages, each this device's own: never the file's id,
   * nor anything made with its key, which everyone the file was sent to shares. Call it
   * once a file is downloaded and kept, when the app says so: the CLI at `> seen`, for the
   * files saved since — or as each is saved, with `--with-receipt`.
   *
   * Only messages this client received from `from` with a file are reported, each once;
   * any other id is ignored, and if none is left nothing is sent. Rejects with
   * `NotAContact` if `from` is no longer a contact, sending nothing.
   */
  async markDownloaded(from: DeviceId, messageIds: string[]): Promise<void> {
    await this.sendReceipt('downloaded', this.undownloadedFrom, from, messageIds);
  }

  /**
   * Tells `from` that the person has seen these group invitations it sent (D28): an
   * invitation receipt, the third kind after read and downloaded (D26) — encrypted by this
   * device for `from` alone, naming the messages that carried the invitations, each this
   * device's own. Call it when the app says so: the CLI at `> seen`, the phone once the
   * invitation is on screen.
   *
   * Not `lasting`, unlike those two: an invitation lives a day, so a receipt that waited
   * longer would be of no use — and the backend is not asked to keep anything for longer.
   * Only invitations this client received from `from` are reported, each once; any other id
   * is ignored, and if none is left nothing is sent. Rejects with `NotAContact` if `from`
   * is no longer a contact, sending nothing.
   */
  async markInvitationSeen(from: DeviceId, messageIds: string[]): Promise<void> {
    await this.sendReceipt('group_seen', this.unseenInvitationsFrom, from, messageIds);
  }

  /** Sends `from` a receipt of this kind for what `pending` has from it among `messageIds`. */
  private async sendReceipt(
    type: 'read' | 'downloaded' | 'group_seen',
    pending: RecentMap<DeviceId>,
    from: DeviceId,
    messageIds: string[],
  ): Promise<void> {
    // Taken now, before anything is awaited, so that two calls never report one message
    // twice. Only messages from `from` are there: never a receipt (D26).
    const ids = [...new Set(messageIds)].filter((id) => pending.get(id) === from);
    for (const id of ids) pending.delete(id);
    if (ids.length === 0) return;
    if (!(await this.contacts.get(from))) throw new NotAContact(from);
    let reported = 0;
    try {
      while (reported < ids.length) {
        const some = ids.slice(reported, reported + READ_MAX_IDS);
        // Read and file receipts wait for a sender who is away, however long (D26); an
        // invitation's does not, since the invitation does not (D28).
        await this.sendInOrder(from, { v: 1, type, ids: some }, type === 'group_seen' ? {} : { lasting: true });
        reported += some.length;
      }
    } catch (error) {
      for (const id of ids.slice(reported)) pending.set(id, from);
      throw error;
    }
  }

  /**
   * Asks for a link to upload a file of at most `size` bytes for `to` — one contact, or
   * several: the file is uploaded once, whoever gets it (D22, D24). Only for contacts in
   * this device's contact book: anyone else is refused with `NotAContact` before anything
   * is sent (D20); the backend refuses them too (`not_a_contact`, D19). Rejects with
   * `ServerError('files_unavailable')` if the backend keeps no files.
   *
   * The file must be encrypted before it is uploaded (D23): the backend, and whoever holds
   * the link, must only ever see ciphertext.
   */
  async uploadLink(to: DeviceId | DeviceId[], size: number): Promise<UploadLink> {
    const receivers = [...new Set(Array.isArray(to) ? to : [to])];
    for (const receiver of receivers) {
      if (!(await this.contacts.get(receiver))) throw new NotAContact(receiver);
    }
    const reply = await this.request({ action: 'upload_link', to: receivers, size }, 'upload_link');
    const same = reply.to.length === receivers.length && receivers.every((r) => reply.to.includes(r));
    if (!same) throw new Error('the backend answered for someone else');
    return { fileId: reply.fileId, to: reply.to, size: reply.size, url: reply.url, expiresIn: reply.expiresIn };
  }

  /**
   * Tells the backend this device has file `fileId` — downloaded, verified, kept. It will
   * get no download link for it again; once everyone it was sent to has said so, the file
   * is deleted (D24). Send it as soon as the file is safe, as a message is acknowledged
   * as soon as it is received (D9).
   */
  async acknowledgeFile(fileId: string): Promise<void> {
    await this.request({ action: 'file_ack', fileId }, 'file_acked');
  }

  /**
   * Asks for a link to download file `fileId`, sent to this device. Rejects with
   * `ServerError('file_invalid')` if there is no such file for this device — unknown,
   * expired, sent to someone else, or from someone no longer a contact — and with
   * `NotAContact` if the backend says it is from a key this device never met (D20).
   */
  async downloadLink(fileId: string): Promise<DownloadLink> {
    const reply = await this.request({ action: 'download_link', fileId }, 'download_link');
    if (reply.fileId !== fileId) throw new Error('the backend answered for another file');
    // Whatever the backend says, a file is only taken from someone met in person.
    const sender = await this.contacts.get(reply.from);
    if (!sender) throw new NotAContact(reply.from);
    return {
      fileId,
      from: reply.from,
      name: nameOf(sender),
      size: reply.size,
      url: reply.url,
      expiresIn: reply.expiresIn,
    };
  }

  /**
   * Starts an invitation (D1, D18): makes a one-time secret, starts announcing a
   * proximity value, and registers with the backend the hash of the key made of the two,
   * together with this device's initials. Show the returned invitation to the person
   * being invited — through an `InvitationCodec` — for `expiresIn` seconds. Whoever
   * accepts it, from beside this device, is added to the contact book and reported to
   * `onInvitee`, once — but only if its MAC proves it held the invitation key. One whose
   * MAC does not match is reported to `onForgedInvitee` and never added (D20).
   *
   * Rejects with `ProximityUnavailable`, having sent nothing, if proximity cannot be
   * announced.
   */
  async invite(initials: Initials, proximity: Proximity): Promise<OpenInvitation> {
    InitialsSchema.parse(initials);
    const invitation: Invitation = { inviter: this.identity.deviceId, secret: newInvitationSecret() };
    const announcement = await proximity.announce(invitation);
    const key = invitationKey(invitation.secret, announcement.value);
    const tokenId = invitationTokenId(key);
    this.forgetExpiredInvitations();
    // Known before the frame goes, so an acceptance can never arrive ahead of it.
    const open = { key, forgetAt: Infinity, announcement };
    this.openInvitations.set(tokenId, open);
    try {
      const reply = await this.request({ action: 'invite', tokenId, initials }, 'invited');
      open.forgetAt = Date.now() + reply.expiresIn * 1000;
      return { invitation, expiresIn: reply.expiresIn, close: () => this.closeInvitation(tokenId) };
    } catch (error) {
      this.closeInvitation(tokenId);
      throw error;
    }
  }

  /**
   * Called when someone accepts one of this device's invitations. They are a contact now:
   * the listener gets them as the contact list has them, label included.
   */
  onInvitee(listener: (invitee: Contact) => void): void {
    this.inviteeListeners.push(listener);
  }

  /**
   * Called when the backend reports an acceptance of one of this device's open
   * invitations whose MAC does not match: a key the invitee did not seal with the
   * invitation key. Only a backend that is not honest — or a bug — can cause this. The
   * key is not added; the invitation stays open until it is accepted or expires.
   */
  onForgedInvitee(listener: () => void): void {
    this.forgedInviteeListeners.push(listener);
  }

  /**
   * Accepts an invitation read from the inviter's screen, from beside the inviter,
   * giving this device's initials. On success the two are contacts, and the inviter's
   * key — as read from the code, not from the backend — is added to the contact book.
   *
   * Rejects with `ProximityUnavailable`, having sent nothing, if proximity cannot be
   * sensed. Rejects with `ServerError('invitation_invalid')` if the backend has no such
   * invitation for the key — unknown, expired, already accepted, or read somewhere else
   * than beside the inviter: nobody can tell which.
   */
  async accept(invitation: Invitation, initials: Initials, proximity: Proximity): Promise<Contact> {
    InitialsSchema.parse(initials);
    if (invitation.inviter === this.identity.deviceId) throw new Error('that is your own invitation');
    const key = invitationKey(invitation.secret, await proximity.sense(invitation));
    this.accepting.add(invitation.inviter);
    try {
      const reply = await this.request(
        {
          action: 'accept',
          tokenId: invitationTokenId(key),
          inviter: invitation.inviter,
          initials,
          mac: invitationMac(key, invitation.inviter, this.identity.deviceId, initials),
        },
        'accepted',
      );
      // The key comes from the code we read, never from the backend.
      if (reply.inviter !== invitation.inviter) throw new Error('the backend answered for someone else');
      return await this.addContact({ deviceId: invitation.inviter, initials: reply.initials });
    } finally {
      this.accepting.delete(invitation.inviter);
    }
  }

  /**
   * Ends the contact with `deviceId`, for both sides (D5, D21): the backend deletes it and
   * every message still waiting between the two, and tells the other device, which drops
   * this one from its list without a word to its owner. Then this device forgets it.
   *
   * And the groups they share (D28): **this device leaves them — unless it made them, and then
   * they are taken out instead.** The others in those groups are told, each, what became of
   * whom; the one removed is not (they are no longer a contact). Resolves what happened to
   * which groups, as they were.
   */
  async removeContact(deviceId: DeviceId): Promise<ContactRemoval> {
    // What this device shares with them, as it is before anything changes: the others in those
    // groups are told what became of them, whatever else handles `contact_removed` meanwhile.
    const shared = await this.sharedGroups(deviceId);
    this.removing.add(deviceId);
    try {
      await this.request({ action: 'remove', contact: deviceId }, 'removed');
      await this.forget(deviceId, 'me', shared);
    } finally {
      this.removing.delete(deviceId);
    }
    return this.sayWhoLeft(deviceId, shared);
  }

  /**
   * What `removeContact(deviceId)` would do to the groups this device shares with them, before it is
   * done, so that the person can be told (D28): the groups this device would leave — it did not make
   * them — and the ones it made, which it stays in and from which they are taken out. Changes nothing
   * and sends nothing; works offline.
   */
  async previewRemoval(deviceId: DeviceId): Promise<ContactRemoval> {
    const me = this.identity.deviceId;
    const result: ContactRemoval = { left: [], removed: [] };
    for (const { group, view } of await this.sharedGroups(deviceId)) (group.creator === me ? result.removed : result.left).push(view);
    return result;
  }

  /**
   * Brings this device's list and the backend's in line (D21). Call it after connecting;
   * apps do when they are opened.
   *
   * - Drops every contact the backend no longer has — removed by the other side while
   *   this device was offline. Unless that would drop all of several contacts at once:
   *   then nothing is dropped and the outcome is `refused`.
   * - Never adds one: a key gets into the list only in person (D20). A contact the
   *   backend has and this device does not — an acceptance this device never saw or
   *   never believed — is ended on the backend, so that neither side has half a contact.
   */
  async syncContacts(): Promise<SyncOutcome> {
    if (this.syncs++ === 0) this.addedDuringSync.clear();
    try {
      const reply = await this.request({ action: 'contacts' }, 'contacts');
      const known = new Set(reply.contacts);
      const mine = (await this.contacts.list()).filter((c) => !this.addedDuringSync.has(c.deviceId));
      const gone = mine.filter((c) => !known.has(c.deviceId));
      const refused = gone.length > 1 && gone.length === mine.length;
      if (!refused) for (const contact of gone) await this.forget(contact.deviceId);

      // Not while an invitation of ours is open, or being accepted by us: the backend may
      // know of that contact a moment before this device does.
      this.forgetExpiredInvitations();
      if (this.openInvitations.size === 0) {
        for (const deviceId of reply.contacts) {
          if (this.accepting.has(deviceId) || (await this.contacts.get(deviceId))) continue;
          await this.request({ action: 'remove', contact: deviceId }, 'removed');
        }
      }
      return refused ? 'refused' : 'synced';
    } finally {
      this.syncs--;
    }
  }

  /**
   * Called when a contact is dropped from this device's list by the other side, or by
   * another device of this person. Not something to announce to the person (D5): it is
   * for keeping what is on screen up to date.
   */
  onContactRemoved(listener: (deviceId: DeviceId) => void): void {
    this.contactRemovedListeners.push(listener);
  }

  /**
   * Takes back what this device sent to `to` and has not been delivered yet: the one
   * message `messageId`, or all of them. Messages only: the backend leaves this device's
   * read receipts for `to` where they are, whatever is asked (D26). The backend does not
   * answer, so there is no way to know what was deleted — by design: that would say
   * whether the receiver got it.
   */
  unsend(to: DeviceId, messageId?: string): void {
    if (!this.socket || !this.connected) throw new Error('not connected');
    const action: ClientAction = { action: 'unsend', to, ...(messageId !== undefined && { messageId }) };
    this.socket.send(JSON.stringify(action));
  }

  /** Closes the connection, once the answers to group invitations on their way are sent. */
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState === 3) return; // WebSocket.CLOSED
    await Promise.allSettled([...this.background]);
    await new Promise<void>((resolve) => {
      if (socket.readyState === 3) return resolve();
      this.closeListeners.push(resolve);
      socket.close();
    });
  }

  /**
   * Sends a frame and waits for the reply of type `expects` (or an error). Rejects if no
   * answer has come after REQUEST_TIMEOUT_MS.
   */
  private request<T extends Reply['type']>(
    action: ClientAction,
    expects: T,
    onAnswer?: (reply: Extract<Reply, { type: T }>) => void,
  ): Promise<Extract<Reply, { type: T }>> {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.connected) {
        reject(new Error('not connected'));
        return;
      }
      const waiting = {
        expects,
        resolve: (reply: Reply) => {
          clearTimeout(timer);
          onAnswer?.(reply as Extract<Reply, { type: T }>);
          resolve(reply as Extract<Reply, { type: T }>);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const at = this.pending.indexOf(waiting);
        if (at === -1) return;
        this.pending.splice(at, 1);
        this.abandoned.set(expects, (this.abandoned.get(expects) ?? 0) + 1);
        reject(new Error('no answer from the server'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.push(waiting);
      this.socket.send(JSON.stringify(action));
    });
  }

  /**
   * Encrypts `payload` for `to` and sends it once every `send` before it is answered, so
   * that each `sent` answers the frame it is for. `onSent` is called as the answer is
   * handled, before the next event is. `lasting`: kept by the backend until `to` has it,
   * however long — for read receipts only (D26).
   */
  private sendInOrder(
    to: DeviceId,
    payload: Payload,
    options: { onSent?: (reply: Extract<Reply, { type: 'sent' }>) => void; lasting?: true } = {},
  ): Promise<Extract<Reply, { type: 'sent' }>> {
    const action: ClientAction = {
      action: 'send',
      to,
      ciphertext: encryptFor(this.identity, to, payload),
      ...(options.lasting && { lasting: true }),
    };
    const answered = this.sending.then(() => this.request(action, 'sent', options.onSent));
    this.sending = answered.catch(() => {});
    return answered;
  }

  private reply(event: Reply): void {
    const at = this.pending.findIndex((waiting) => waiting.expects === event.type);
    if (at !== -1) {
      this.pending.splice(at, 1)[0]!.resolve(event);
      return;
    }
    // The late answer to a request that was given up.
    const owed = this.abandoned.get(event.type) ?? 0;
    if (owed > 0) {
      this.abandoned.set(event.type, owed - 1);
      return;
    }
    // Nobody asked for this: whoever is first in line was answered wrongly.
    const first = this.pending.shift();
    first?.reject(new Error(`expected ${first.expects}, got ${event.type}`));
  }

  /**
   * An error answers the oldest request it can be about: `not_a_contact` a send or an
   * upload link, `invitation_invalid` an invite or an accept, `file_invalid` a download
   * link, `files_unavailable` either link; anything else whichever is first.
   */
  private fail(code: ErrorCode): void {
    const about: Partial<Record<ErrorCode, Array<Reply['type']>>> = {
      not_a_contact: ['sent', 'upload_link'],
      invitation_invalid: ['invited', 'accepted'],
      file_invalid: ['download_link'],
      files_unavailable: ['upload_link', 'download_link'],
    };
    const kinds = about[code];
    const at = kinds ? this.pending.findIndex((waiting) => kinds.includes(waiting.expects)) : -1;
    const [waiting] = this.pending.splice(Math.max(at, 0), 1);
    waiting?.reject(new ServerError(code));
  }

  private async addContact(met: { deviceId: DeviceId; initials: Initials }): Promise<Contact> {
    if (this.syncs > 0) this.addedDuringSync.add(met.deviceId);
    return this.contacts.addMet(met);
  }

  /**
   * Drops a contact from the list, and what was sent to it (D21: nothing about a former
   * contact is kept), telling the listeners if it was there.
   */
  private async forget(deviceId: DeviceId, by: 'me' | 'them' = 'them', shared?: Array<{ group: Group; view: GroupView }>): Promise<void> {
    await this.sent.forget(deviceId);
    await this.proposals.forget(deviceId);
    await this.invitationBook.forget(deviceId);
    await this.leaveSharedGroups(deviceId, by, shared);
    if (!(await this.contacts.remove(deviceId))) return; // already gone: nothing to tell
    // A group proposed with them cannot be created now: those still waiting are told.
    this.inBackground(this.settleGroups());
    for (const listener of this.contactRemovedListeners) listener(deviceId);
  }

  /** The groups this device is in with `deviceId`, as they are — and as this device calls everyone. */
  private async sharedGroups(deviceId: DeviceId): Promise<Array<{ group: Group; view: GroupView }>> {
    const contacts = await this.contacts.list();
    return (await this.groupBook.list())
      .filter((group) => group.roster.includes(deviceId))
      .map((group) => ({ group, view: viewOfGroup(group, this.identity.deviceId, this.ownName, contacts) }));
  }

  /**
   * A contact ends (D21), and with them the groups they share with this device (D28). **The one
   * who removes leaves — unless they made the group, and then the other is taken out.**
   * - This device removed them (`me`): it leaves each group, unless it made it, when they go.
   * - They removed this device (`them`): if they made it, this device is taken out; otherwise
   *   they left, and are gone from its list.
   * Quietly, as a contact ending is (D21): the book only, and a listener for an app to keep its
   * screen right. Idempotent: other processes of this device, told of the same ending, agree.
   */
  private async leaveSharedGroups(
    deviceId: DeviceId,
    by: 'me' | 'them',
    // The groups as they were when this device began to remove them, if it is the one removing: another
    // process of this device, told of the same ending, may have changed them since.
    shared?: Array<{ group: Group; view: GroupView }>,
  ): Promise<void> {
    const me = this.identity.deviceId;
    for (const { group, view } of shared ?? (await this.sharedGroups(deviceId))) {
      const iMadeIt = group.creator === me;
      const out = by === 'me' ? !iMadeIt : group.creator === deviceId;
      if (out) await this.groupBook.remove(group.ref);
      else await this.groupBook.dropMember(group.ref, deviceId);
      if (by === 'them' && out) for (const listener of this.groupChangeListeners) listener({ kind: 'taken_out', group: view });
    }
  }

  /**
   * Tells each of the others in the groups this device just ended with `deviceId` what became of
   * whom (D28): that this device left — no one is named — or, if it made the group, that it took
   * `deviceId` out, by their tag. Not `deviceId`, who is no longer a contact. One that cannot be
   * told — not connected, not a contact any more — is not; the group stays as they have it.
   */
  private async sayWhoLeft(deviceId: DeviceId, shared: Array<{ group: Group; view: GroupView }>): Promise<ContactRemoval> {
    const me = this.identity.deviceId;
    const result: ContactRemoval = { left: [], removed: [] };
    for (const { group, view } of shared) {
      const iMadeIt = group.creator === me;
      (iMadeIt ? result.removed : result.left).push(view);
      const payload: Payload = iMadeIt
        ? { v: 1, type: 'group_exit', id: group.id, member: groupMemberTag(me, group.id, deviceId) }
        : { v: 1, type: 'group_exit', id: group.id };
      for (const to of group.roster.filter((d) => d !== me && d !== deviceId)) {
        await this.sendInOrder(to, payload).catch(() => {});
      }
    }
    return result;
  }

  /**
   * A member says it left a group, or the creator says it took one out (D28) — `sender` is a
   * contact. Believed only for a group this device is in, with `sender` in it; and a member
   * taken out only from the group's creator. A change to the book, quietly; the listeners tell
   * an app. If the creator takes this device out, it is out.
   */
  private async handleGroupExit(sender: Contact, payload: GroupExitPayload): Promise<void> {
    const me = this.identity.deviceId;
    const contacts = await this.contacts.list();
    const found = (await this.groupBook.list()).find((g) => g.id === payload.id && g.roster.includes(sender.deviceId));
    if (!found) return;
    const before = viewOfGroup(found, me, this.ownName, contacts);
    const member = { deviceId: sender.deviceId, name: nameOf(sender) };
    if (payload.deleted) {
      // The creator deleted the group, for everyone: nobody else can.
      if (found.creator !== sender.deviceId) return;
      await this.groupBook.remove(found.ref);
      for (const listener of this.groupChangeListeners) listener({ kind: 'deleted', group: before });
      return;
    }
    if (payload.member === undefined) {
      // The sender left: whoever it is.
      await this.groupBook.dropMember(found.ref, sender.deviceId);
      await this.tellGroupChange('left', found.ref, before, member);
      return;
    }
    // The creator took a member out: nobody else can.
    if (found.creator !== sender.deviceId) return;
    const target = found.roster.find((d) => groupMemberTag(sender.deviceId, found.id, d) === payload.member);
    if (!target || target === sender.deviceId) return;
    if (target === me) {
      await this.groupBook.remove(found.ref);
      for (const listener of this.groupChangeListeners) listener({ kind: 'taken_out', group: before });
      return;
    }
    const gone = before.members.find((m) => m.deviceId === target);
    await this.groupBook.dropMember(found.ref, target);
    await this.tellGroupChange('removed', found.ref, before, gone);
  }

  private async tellGroupChange(kind: 'left' | 'removed', ref: string, before: GroupView, member?: GroupMember): Promise<void> {
    // The group as it is now: without them, unless that left nothing of it.
    const now = (await this.groupBook.list()).find((g) => g.ref === ref);
    const group = now ? viewOfGroup(now, this.identity.deviceId, this.ownName, await this.contacts.list()) : before;
    for (const listener of this.groupChangeListeners) listener({ kind, group, ...(member && { member }) });
  }

  private closeInvitation(tokenId: string): void {
    this.openInvitations.get(tokenId)?.announcement.stop();
    this.openInvitations.delete(tokenId);
  }

  private forgetExpiredInvitations(): void {
    const now = Date.now();
    for (const [tokenId, open] of this.openInvitations) {
      if (open.forgetAt <= now) this.closeInvitation(tokenId);
    }
  }

  /** Believed only if the MAC shows it was made with the key of one of our invitations. */
  private async handleInvitee(event: Extract<ServerEvent, { type: 'invitee' }>): Promise<void> {
    this.forgetExpiredInvitations();
    const open = this.openInvitations.get(event.tokenId);
    if (!open) return; // not one of ours, or no longer open
    const proven =
      InitialsSchema.safeParse(event.initials).success &&
      verifyInvitationMac(open.key, this.identity.deviceId, event.invitee, event.initials, event.mac);
    if (!proven) {
      // Not sealed with our key: the backend, or someone, swapped the key or the initials.
      for (const listener of this.forgedInviteeListeners) listener();
      return;
    }
    // The only way an invitee's key gets in.
    const invitee = await this.addContact({ deviceId: event.invitee, initials: event.initials });
    this.closeInvitation(event.tokenId); // one use
    for (const listener of this.inviteeListeners) listener(invitee);
  }

  /**
   * A read receipt from `sender`, a contact in this device's own book. Only ids recorded
   * as sent to `sender` count, and each only once: taking them out of the SentBook is what
   * reports them. So an id sent to someone else is left for them, an id never sent — or a
   * receipt's — matches nothing, and a receipt repeated, or naming an id again, finds the
   * record gone. Nothing else changes.
   */
  private async handleRead(sender: Contact, ids: string[]): Promise<void> {
    const read = await this.sent.take(sender.deviceId, ids, 'read');
    if (read.length === 0) return;
    const receipt: ReadReceipt = {
      from: sender.deviceId,
      name: nameOf(sender),
      messages: read.map(({ id, sentAt }) => ({ id, sentAt })),
    };
    for (const listener of this.readListeners) listener(receipt);
  }

  /**
   * A file receipt from `sender`: the same rules as a read receipt, and only for messages
   * that carried a file — recorded as sent to `sender`, each once. The file's id is this
   * device's own record of it, never anything the receipt says.
   */
  private async handleDownloaded(sender: Contact, ids: string[]): Promise<void> {
    const downloaded = await this.sent.take(sender.deviceId, ids, 'downloaded');
    if (downloaded.length === 0) return;
    const receipt: DownloadReceipt = {
      from: sender.deviceId,
      name: nameOf(sender),
      files: downloaded.map(({ id, fileId, sentAt }) => ({ id, fileId: fileId!, sentAt })),
    };
    for (const listener of this.downloadListeners) listener(receipt);
  }

  /**
   * A group invitation from `sender`, a contact (D28). What it means is decided by this
   * device's own contacts, as they are now; the app is shown it, once; and, if it lists this
   * device, it is kept — until answered, or a day old — since the backend forgets it when it
   * is acknowledged. One this device cannot join, because it has not met everyone, it says
   * so to the creator by itself, and acknowledges once that answer is on its way.
   */
  private async handleInvitation(id: string, sender: Contact, payload: GroupInvitePayload): Promise<void> {
    const invitation = examineInvitation(id, this.identity.deviceId, this.ownName, sender, payload, await this.contacts.list());
    this.delivered.add(id);
    // Until the app says the person saw it (`markInvitationSeen`), and only from its creator.
    this.unseenInvitationsFrom.set(id, sender.deviceId);
    const cannot = invitation.listed && invitation.strangers > 0;
    // Kept only if it is about this device; and only once per group, whoever sends it again.
    const fresh =
      (invitation.joinable || cannot) &&
      (await this.invitationBook.add({
        creator: sender.deviceId,
        id: payload.id,
        messageId: id,
        receivedAt: Math.floor(Date.now() / 1000),
        tags: payload.members,
        status: cannot ? 'cannot_join' : 'invited',
      }));
    if (fresh || !(invitation.joinable || cannot)) for (const listener of this.groupInviteListeners) listener(invitation);
    if (cannot) {
      // Tells the creator, by itself (D28). Not awaited: its own answer is an event this
      // very queue has to handle. Acknowledged once the answer is on its way — and so again,
      // answered again, if it could not be sent.
      this.inBackground(this.answerCannotJoin(sender.deviceId, invitation.groupId, id));
    } else {
      this.acknowledge(id);
    }
  }

  /**
   * Tells `creator` this device cannot join its group `groupId` (D28), encrypted, in an
   * ordinary message; then acknowledges the invitation, which the backend keeps until then.
   * If it cannot be sent — not connected — the invitation is not acknowledged and comes
   * again, and is answered again, next time. If the backend refuses it (`not_a_contact`)
   * there is nothing to retry.
   */
  private async answerCannotJoin(creator: DeviceId, groupId: GroupId, invitationId: string): Promise<void> {
    try {
      await this.sendInOrder(creator, { v: 1, type: 'group_answer', id: groupId, answer: 'cannot_join' });
    } catch (error) {
      if (!(error instanceof ServerError && error.code === 'not_a_contact')) return;
    }
    this.acknowledge(invitationId);
  }

  /**
   * `sender` says it cannot join group `id`. Believed only if this device proposed `id` and
   * invited `sender` to it, once (the ProposalBook decides); then the group cannot be
   * created, and the listeners are told.
   */
  private async handleGroupAnswer(sender: Contact, id: GroupId, answer: Answer): Promise<void> {
    const proposal = await this.proposals.markAnswer(id, sender.deviceId, answer);
    const what = { cannot_join: 'cannot_join', join: 'joined', decline: 'declined' } as const;
    await this.tellGroupStatus(sender, proposal, what[answer]);
    if (proposal?.created) {
      await this.establish(proposal);
      await this.tellGroupStatus(sender, proposal, 'created');
    }
    // The group is settled, or not: who is yet to hear how it ended is told — after a moment,
    // for answers that come together to be all in, so that nobody is told what they are
    // about to say themselves.
    if (proposal && (proposal.created || proposal.failed)) {
      this.inBackground(new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS)).then(() => this.settleGroups()));
    }
  }

  /**
   * The creator of an invitation this device holds says how the group ended. Believed only
   * from the creator of that very invitation, once. `cancelled`: whatever it was waiting
   * for, it is not. `created`: only if this device joined, and only if it is the list it
   * joined — the same tags, in the same order. Then this device is in the group.
   */
  private async handleGroupResult(sender: Contact, payload: GroupResultPayload): Promise<void> {
    const stored = await this.invitationBook.get(sender.deviceId, payload.id);
    if (!stored) return;
    let status: 'created' | 'cancelled';
    if (payload.result === 'cancelled') {
      status = 'cancelled';
    } else {
      const list = stored.tags.length === payload.members.length && stored.tags.every((tag, at) => tag === payload.members[at]);
      if (stored.status !== 'joined' || !list) return;
      const contacts = await this.contacts.list();
      const me = this.identity.deviceId;
      // Everyone in it, in the creator's order, by device id — all of them people this device met.
      const roster = stored.tags.map((tag) =>
        tag === groupMemberTag(sender.deviceId, stored.id, me)
          ? me
          : contacts.find((c) => groupMemberTag(sender.deviceId, stored.id, c.deviceId) === tag)?.deviceId,
      );
      if (roster.some((d) => d === undefined)) return; // someone it met is no longer a contact: not a group it can be in
      await this.groupBook.add({
        id: stored.id,
        creator: sender.deviceId,
        createdAt: Math.floor(Date.now() / 1000),
        roster: roster as DeviceId[],
        fingerprint: groupFingerprint(sender.deviceId, stored.id, stored.tags),
      });
      status = 'created';
      // The list this device joined is now its group: tell the others, so they can compare (D29).
      this.inBackground(this.settleGroups());
    }
    const moved = await this.invitationBook.move(sender.deviceId, stored.id, status === 'created' ? ['joined'] : ['invited', 'joined'], status);
    if (!moved) return;
    const view = viewOfInvitation(moved, this.identity.deviceId, this.ownName, await this.contacts.list(), Math.floor(Date.now() / 1000));
    if (view) for (const listener of this.groupResultListeners) listener(view, status);
  }

  /**
   * `sender`, a member, says which list it accepted for the group (D29). Compared with the one
   * this device accepted — the group in its book, or the invitation it joined and was not yet told
   * was created. The same: the group is one, as far as these two can tell. Not the same: the creator
   * gave them different lists, and this device leaves the group — as `sender` does on its side, being
   * told this device's list in answer — or, if it only joined, the invitation is cancelled. From someone this device does not have in its
   * list it compares nothing; it says its own, once, so that they can compare (`reply`).
   * About a group this device is not in, nothing.
   */
  private async handleGroupConfirm(sender: Contact, payload: GroupConfirmPayload): Promise<void> {
    const me = this.identity.deviceId;
    const contacts = await this.contacts.list();
    const group = (await this.groupBook.list()).find((g) => g.ref === payload.group);
    const joined = group ? undefined : (await this.invitationBook.list()).find((i) => i.status === 'joined' && groupKey(i.creator, i.id) === payload.group);
    const mine = group ? group.fingerprint : joined && groupFingerprint(joined.creator, joined.id, joined.tags);
    if (!mine) return;
    const listed = group
      ? group.roster.includes(sender.deviceId)
      : joined!.tags.includes(groupMemberTag(joined!.creator, joined!.id, sender.deviceId));
    if (!listed) {
      // Someone who has this device in their group, and this device does not have them: the lists differ.
      if (!payload.reply) {
        this.inBackground(this.sendInOrder(sender.deviceId, { v: 1, type: 'group_confirm', group: payload.group, fingerprint: mine, reply: true }));
      }
      return;
    }
    const member = { deviceId: sender.deviceId, name: nameOf(sender) };
    let view: GroupView;
    if (group) {
      view = viewOfGroup(group, me, this.ownName, contacts);
    } else {
      const held = viewOfInvitation(joined!, me, this.ownName, contacts, Math.floor(Date.now() / 1000));
      if (!held) return;
      view = {
        id: held.groupId,
        name: held.name,
        membersName: held.name,
        madeByMe: false,
        ref: payload.group,
        creator: held.creator,
        members: held.members,
        createdAt: joined!.receivedAt,
      };
    }
    if (mine === payload.fingerprint) {
      for (const listener of this.groupChangeListeners) listener({ kind: 'verified', group: view, member });
      return;
    }
    // Not the group the creator told this member of: this device is out of it, on its own side. And
    // `sender` is told this device's own list, if it was not by this device's own check already — its
    // group may be gone here before this device said anything, and both must find out.
    if (!payload.reply) {
      this.inBackground(this.sendInOrder(sender.deviceId, { v: 1, type: 'group_confirm', group: payload.group, fingerprint: mine, reply: true }));
    }
    if (group) await this.groupBook.remove(group.ref);
    else await this.invitationBook.move(joined!.creator, joined!.id, ['joined'], 'cancelled');
    for (const listener of this.groupChangeListeners) listener({ kind: 'mismatch', group: view, member });
  }

  /**
   * An invitation receipt from `sender`: the same rules as a read receipt (D26) — only ids
   * recorded as invitations sent to `sender`, each once; anything else, a message, an id
   * sent to someone else, one already reported, matches nothing. What it is for is the
   * group it invited `sender` to, and only then is `sender` marked seen in it.
   */
  private async handleInvitationSeen(sender: Contact, ids: string[]): Promise<void> {
    for (const record of await this.sent.take(sender.deviceId, ids, 'invitation_seen')) {
      if (record.groupId === undefined) continue;
      await this.tellGroupStatus(sender, await this.proposals.markSeen(record.groupId, sender.deviceId), 'seen');
    }
  }

  private async tellGroupStatus(sender: Contact, proposal: Proposal | undefined, what: GroupStatusEvent): Promise<void> {
    if (!proposal) return;
    const status = statusOf(proposal, this.ownName, await this.contacts.list(), Math.floor(Date.now() / 1000));
    const from = { deviceId: sender.deviceId, name: nameOf(sender) };
    for (const listener of this.groupStatusListeners) listener(status, from, what);
  }

  /**
   * The group a message says it was said in (D29), as this device can tell: named if this device
   * is in it and `from` is in it; otherwise only its ref. Only a label — nothing is refused, and
   * a message for a group that is gone since is shown all the same.
   */
  private async contextOf(ref: GroupRef, from: DeviceId): Promise<{ ref: GroupRef; name?: string }> {
    const group = (await this.groupBook.list()).find((g) => g.ref === ref && g.roster.includes(from));
    if (!group) return { ref };
    return { ref, name: viewOfGroup(group, this.identity.deviceId, this.ownName, await this.contacts.list()).name };
  }

  /** Once per connection for each message; a repeat within one connection is not needed. */
  private acknowledge(id: string): void {
    if (!this.connected || this.acknowledged.has(id)) return;
    this.acknowledged.add(id);
    this.socket?.send(JSON.stringify({ action: 'ack', messageId: id } satisfies ClientAction));
  }

  private async handle(event: ServerEvent): Promise<void> {
    switch (event.type) {
      case 'message': {
        const { id, from, ciphertext } = event.envelope;
        if (this.delivered.has(id)) {
          this.acknowledge(id); // shown already; make sure the backend lets go of it
          return;
        }
        // Only from a contact (D20): whatever key the backend claims a message is from,
        // it is shown only if this device met that key in person. Not acknowledged
        // either, so if it is a contact being added at this very moment, the message
        // comes again on the next fetch.
        const sender = await this.contacts.get(from);
        if (!sender) return;
        let payload: Payload;
        try {
          payload = decryptFrom(this.identity, from, ciphertext);
        } catch {
          return; // not for us, or not from who it claims: drop it
        }
        if (payload.type === 'read' || payload.type === 'downloaded') {
          // Nobody to tell: keep it on the backend, where it waits, for a client that has
          // someone (D26). Otherwise acknowledged whether or not it matched anything.
          if (this.readListeners.length === 0 && this.downloadListeners.length === 0) return;
          // Acknowledged once handled: if the SentBook cannot be read, it comes again.
          if (payload.type === 'read') await this.handleRead(sender, payload.ids);
          else await this.handleDownloaded(sender, payload.ids);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (event.envelope.expiresAt === undefined) {
          // A message asked to last: only a receipt may (D26). Not shown — a message
          // never outlives its day (D8) — and acknowledged, so it does not wait forever.
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (payload.type === 'group_invite') {
          if (this.groupInviteListeners.length === 0) return; // nobody to give it to: keep it
          await this.handleInvitation(id, sender, payload);
          return;
        }
        if (payload.type === 'group_seen') {
          // Nobody to tell: keep it on the backend, for a client that has someone.
          if (this.groupStatusListeners.length === 0) return;
          await this.handleInvitationSeen(sender, payload.ids);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (payload.type === 'group_answer') {
          // Nobody to tell: keep it on the backend, for a client that has someone.
          if (this.groupStatusListeners.length === 0) return;
          await this.handleGroupAnswer(sender, payload.id, payload.answer);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (payload.type === 'group_exit') {
          // Nobody to tell: keep it on the backend, for a client that has someone.
          if (this.groupChangeListeners.length === 0) return;
          await this.handleGroupExit(sender, payload);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (payload.type === 'group_confirm') {
          // Nobody to tell: keep it on the backend, for a client that has someone.
          if (this.groupChangeListeners.length === 0) return;
          await this.handleGroupConfirm(sender, payload);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (payload.type === 'group_result') {
          // Nobody to tell: keep it on the backend, for a client that has someone.
          if (this.groupResultListeners.length === 0) return;
          await this.handleGroupResult(sender, payload);
          this.delivered.add(id);
          this.acknowledge(id);
          return;
        }
        if (this.messageListeners.length === 0) return; // nobody to give it to: keep it
        this.delivered.add(id);
        // Until the app says the person saw it (`markRead`), or has its file
        // (`markDownloaded`), and only from its sender (D26).
        this.unreadFrom.set(id, from);
        if (payload.file) this.undownloadedFrom.set(id, from);
        const message: IncomingMessage = {
          id,
          from,
          name: nameOf(sender),
          text: payload.text,
          ...(payload.file && { file: payload.file }),
          ...(payload.group !== undefined && { group: await this.contextOf(payload.group, from) }),
        };
        for (const listener of this.messageListeners) listener(message);
        // The app has it now, so the backend deletes it (D9): from here on it exists only
        // in this app's memory. If the connection is already gone, it comes again next time.
        this.acknowledge(id);
        return;
      }
      case 'sent':
      case 'invited':
      case 'accepted':
      case 'removed':
      case 'contacts':
      case 'upload_link':
      case 'download_link':
      case 'file_acked':
        this.reply(event);
        return;
      case 'contact_removed':
        // Only ever removes: whatever the backend says, it cannot add a key this way. Not when
        // this client is removing it itself: `removeContact` does what follows.
        if (!this.removing.has(event.contact)) await this.forget(event.contact);
        return;
      case 'invitee':
        await this.handleInvitee(event);
        return;
      case 'error':
        this.fail(event.code);
        return;
    }
  }
}
