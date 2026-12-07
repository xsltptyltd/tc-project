// Everything the core logic needs from the outside world. The handlers never touch
// AWS directly: they are given these, so tests and the local server can supply
// in-memory versions.
import type { DeviceId, Envelope, Initials, ServerEvent } from 'tc-protocol';

export interface Connection {
  connectionId: string;
  deviceId: DeviceId;
  /** epoch seconds */
  connectedAt: number;
}

/**
 * A file `from` is sending, once, to everyone in `to` (D22, D24): what the backend knows
 * of it. Not its content, which is encrypted and kept by a `FileStorage`, nor its name or
 * type, nor its key: those travel in messages.
 */
export interface FileRecord {
  fileId: string;
  from: DeviceId;
  /** every receiver, each with a grant of its own until it has the file */
  to: DeviceId[];
  /** the most the upload link takes, in bytes */
  size: number;
  /** epoch seconds; nobody can upload or download it from then on */
  expiresAt: number;
}

/**
 * One receiver's right to download a file (D24) — what a message's own copy is to a
 * message: it goes when that receiver has the file, while the others keep theirs.
 */
export interface FileGrant {
  fileId: string;
  from: DeviceId;
  to: DeviceId;
  size: number;
  expiresAt: number;
}

export interface Store {
  putConnection(connection: Connection): Promise<void>;
  deleteConnection(connectionId: string): Promise<void>;
  getConnection(connectionId: string): Promise<Connection | undefined>;
  /** A device may be connected more than once. */
  listConnections(deviceId: DeviceId): Promise<Connection[]>;
  putMessage(envelope: Envelope): Promise<void>;
  /**
   * Messages addressed to `deviceId`, oldest first (two sent within the same second may
   * come in either order). Only those with `expiresAt > now`: expiry is enforced here,
   * on read, whatever the storage does on its own (D8). And lasting ones, which have no
   * `expiresAt`, whatever their age (D26).
   */
  listMessages(deviceId: DeviceId, now: number): Promise<Envelope[]>;
  /**
   * Deletes message `messageId` if it is addressed to `deviceId`, and does nothing
   * otherwise: a device can only ever delete its own incoming messages.
   */
  deleteMessage(deviceId: DeviceId, messageId: string): Promise<void>;
  /**
   * Records that message `messageId` to `to` is being handed to its receiver; from then
   * on its sender can no longer take it back. Resolves false if the message no longer
   * exists (taken back, acknowledged or expired): it must then not be delivered.
   */
  markDelivered(to: DeviceId, messageId: string): Promise<boolean>;
  /**
   * Deletes what `from` sent to `to` and was never marked delivered: the one message
   * `messageId` if given, otherwise all of them. Anything else is left alone — and so is
   * a lasting message, a read receipt, delivered or not: once said, it cannot be taken
   * back by its sender, by id or with the rest (D26).
   */
  unsendMessages(from: DeviceId, to: DeviceId, messageId?: string): Promise<void>;
  /**
   * Deletes every message between `a` and `b`, in both directions, delivered or not:
   * what happens to them when the two stop being contacts (D5).
   */
  deleteMessagesBetween(a: DeviceId, b: DeviceId): Promise<void>;
  /**
   * Records a file being sent, with a grant for each receiver, all at once (D22, D24).
   * File ids are random: one is never recorded twice.
   */
  putFile(file: FileRecord): Promise<void>;
  /**
   * `to`'s grant for file `fileId`, if it still has one and the file has `expiresAt > now`;
   * otherwise undefined. Found only by its own receiver, as a message is only deleted by
   * its receiver (D9).
   */
  getFile(to: DeviceId, fileId: string, now: number): Promise<FileGrant | undefined>;
  /**
   * Counts one more download link given to `to` for file `fileId`. Resolves true if `to`
   * has a grant for it and had been given fewer than `max`; false otherwise, and then
   * nothing is counted. Two asked for at the same moment are never both counted as one:
   * one of them may be refused instead (D27).
   */
  countDownloadLink(to: DeviceId, fileId: string, max: number): Promise<boolean>;
  /**
   * Ends `to`'s grant for file `fileId`, if it has one. Resolves true if that was the last
   * grant — nobody is left waiting for the file, which is forgotten, and its bytes can be
   * deleted; false otherwise, including when `to` had no grant.
   */
  releaseFile(to: DeviceId, fileId: string): Promise<boolean>;
  /**
   * Ends every grant between `a` and `b`, in both directions: what happens to their files
   * when the two stop being contacts (D5). Resolves the ids of the files nobody is left
   * waiting for.
   */
  releaseFilesBetween(a: DeviceId, b: DeviceId): Promise<string[]>;
}

/**
 * An invitation waiting to be accepted (D1, D18). The backend knows it by a hash of its
 * key and never sees the key, the secret in the code, or the proximity value. The
 * initials are the inviter's, given with the invitation: they are kept only as long as
 * the invitation.
 */
export interface InvitationRecord {
  tokenId: string;
  inviter: DeviceId;
  initials: Initials;
  /** epoch seconds; it cannot be accepted from then on */
  expiresAt: number;
  /** Set by the first acceptance; nobody can accept it after that. */
  acceptedBy?: DeviceId;
}

/**
 * Invitations, and the contacts they create (D5, D18, D19). Both stores implement it
 * next to `Store`; kept apart because it is its own concern.
 */
export interface ContactStore {
  /** Resolves false, and changes nothing, if an invitation with that token id exists. */
  putInvitation(invitation: InvitationRecord): Promise<boolean>;
  /**
   * Accepts invitation `tokenId` for `invitee`, once: only if it exists, is `inviter`'s,
   * has `expiresAt > now` and was not accepted yet. In the same step, the inviter and the
   * invitee become contacts of each other — two mirrored records, both or neither (D5);
   * if they already were, nothing changes. All of it is checked and written as one
   * step, so two devices racing for one invitation cannot both get it. Resolves the
   * invitation as accepted, or undefined, without saying why.
   */
  acceptInvitation(
    tokenId: string,
    parties: { inviter: DeviceId; invitee: DeviceId },
    now: number,
  ): Promise<InvitationRecord | undefined>;
  /** Whether `other` is a contact of `owner`. */
  isContact(owner: DeviceId, other: DeviceId): Promise<boolean>;
  /** Every contact of `owner`. */
  listContacts(owner: DeviceId): Promise<DeviceId[]>;
  /**
   * Ends the contact between `a` and `b`: both records, together (D5). Nothing about it
   * is kept. Doing it again, or for two who never were contacts, changes nothing.
   */
  removeContact(a: DeviceId, b: DeviceId): Promise<void>;
}

/** A signed link to one file. Anyone holding it can use it, until it expires. */
export interface FileLink {
  url: string;
  /** epoch seconds; the link is refused from then on */
  expiresAt: number;
}

/**
 * Where files go: encrypted media, as opaque bytes. Files are encrypted on the sending
 * device, so the storage only ever holds ciphertext it cannot read (D22). Devices never
 * send a file through the websocket: the backend hands them signed, expiring links, and
 * they upload and download over plain HTTP — straight to S3 on AWS, or to the local
 * server in development. Kept apart from `Store` and `ContactStore`: files are not in
 * the table.
 *
 * A file id is 32 random bytes, base64url (`newFileId()` in `core/files.ts`); anything
 * else is refused with a RangeError, as are lifetimes and sizes out of range.
 */
export interface FileStorage {
  /**
   * A link to upload file `fileId` with an HTTP PUT of its bytes as the body, declaring
   * its length, for `expiresInSeconds` (1 s to 24 hours). Only a body of exactly `size`
   * bytes is taken; any other is refused and nothing is stored. Exactly, not at most:
   * that is what a presigned S3 PUT can enforce — the length is part of its signature —
   * and a device knows the size of what it encrypted (D25). An upload replaces anything
   * already stored under that id.
   */
  createUploadLink(fileId: string, options: { size: number; expiresInSeconds: number }): Promise<FileLink>;
  /**
   * A link to download file `fileId` with an HTTP GET, for `expiresInSeconds` (1 s to 24
   * hours). The file need not exist yet: the link can be made before the upload, and
   * answers 404 until then.
   */
  createDownloadLink(fileId: string, options: { expiresInSeconds: number }): Promise<FileLink>;
  /**
   * Deletes file `fileId`; its download links answer 404 from then on. Deleting a file
   * that does not exist does nothing. An upload link still within its lifetime can
   * store it again.
   */
  deleteFile(fileId: string): Promise<void>;
}

export interface Transport {
  /** Resolves false when the connection no longer exists. */
  post(connectionId: string, event: ServerEvent): Promise<boolean>;
}

export interface Deps {
  store: Store;
  transport: Transport;
  /** epoch seconds */
  now(): number;
  newId(): string;
  /**
   * How long an unacknowledged message is kept. MESSAGE_TTL_SECONDS (24 hours) when
   * deployed; tests and local runs may use less, to watch messages expire.
   */
  messageTtlSeconds: number;
  contacts: ContactStore;
  /**
   * How long an invitation can be accepted. INVITATION_TTL_SECONDS (20 s) by default;
   * never more than INVITATION_TTL_MAX_SECONDS.
   */
  invitationTtlSeconds: number;
  /**
   * Where files are kept, and what makes their links (D22). Without it, a backend has no
   * files, and asking for a link is answered `files_unavailable`.
   */
  files?: FileStorage;
  /**
   * How long a file link lasts: FILE_LINK_TTL_SECONDS (2 minutes) by default, never more
   * than FILE_LINK_TTL_MAX_SECONDS, and never past the file's own end. The file itself
   * lasts `messageTtlSeconds`, like the message it is sent with (D24).
   */
  fileLinkTtlSeconds: number;
}
