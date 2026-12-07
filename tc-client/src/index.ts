// One device's connection to the backend: connect, send, receive.
// Uses the standard WebSocket interface, which exists in Node 22+, in browsers and in
// React Native, so the command-line client and the phone app share this code.
import {
  createAuthToken,
  decryptFrom,
  encryptFor,
  invitationKey,
  invitationMac,
  invitationTokenId,
  newInvitationSecret,
  verifyInvitationMac,
  type Identity,
} from 'tc-crypto';
import {
  InitialsSchema,
  READ_MAX_IDS,
  type ClientAction,
  type DeviceId,
  type ErrorCode,
  type FileAttachment,
  type Initials,
  type Payload,
  type ServerEvent,
} from 'tc-protocol';
import { ContactList, MemoryContactBook, nameOf, NotAContact, type Contact, type ContactBook } from './contacts';
import type { Invitation, OpenInvitation } from './invitation';
import type { Announcement, Proximity } from './proximity';
import { RecentIds, RecentMap } from './recent-ids';
import { memorySentBook, type SentBook } from './sent-book';

export * from './contacts';
export * from './file-transfer';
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
   */
  constructor(
    private readonly identity: Identity,
    private readonly url: string,
    contacts: ContactBook = new MemoryContactBook(),
    private readonly sent: SentBook = memorySentBook(),
  ) {
    this.contacts = new ContactList(contacts);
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
   * value — encrypted with the text, so only `to` can read them (D24).
   */
  async send(to: DeviceId, text: string, file?: FileAttachment): Promise<SendReceipt> {
    if (!(await this.contacts.get(to))) throw new NotAContact(to);
    const sentAt = Math.floor(Date.now() / 1000);
    // Recorded as the answer is handled, before any later event: a receipt is believed
    // only for a message recorded as sent to the one it comes from (D26). Only messages
    // are recorded — never receipts — so there is no receipt for a receipt.
    let recorded: Promise<void> = Promise.resolve();
    const reply = await this.sendInOrder(to, { v: 1, text, ...(file && { file }) }, {
      onSent: (sent) => {
        recorded = this.sent.put({ id: sent.messageId, to, sentAt, ...(file && { fileId: file.id }) });
      },
    });
    // The message is sent either way: if it could not be recorded, its receipt is ignored.
    await recorded.catch(() => {});
    return { messageId: reply.messageId };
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

  /** Sends `from` a receipt of this kind for what `pending` has from it among `messageIds`. */
  private async sendReceipt(
    type: 'read' | 'downloaded',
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
        await this.sendInOrder(from, { v: 1, type, ids: some }, { lasting: true });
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
   */
  async removeContact(deviceId: DeviceId): Promise<void> {
    await this.request({ action: 'remove', contact: deviceId }, 'removed');
    await this.forget(deviceId);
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

  close(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState === 3) return Promise.resolve(); // WebSocket.CLOSED
    return new Promise((resolve) => {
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
  private async forget(deviceId: DeviceId): Promise<void> {
    await this.sent.forget(deviceId);
    if (!(await this.contacts.remove(deviceId))) return; // already gone: nothing to tell
    for (const listener of this.contactRemovedListeners) listener(deviceId);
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
        // Only ever removes: whatever the backend says, it cannot add a key this way.
        await this.forget(event.contact);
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
