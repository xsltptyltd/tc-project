// Wire contract between tap-chat clients and the backend.
// Types, constants and validation only — no crypto, no I/O.
import { z } from 'zod';

/** How long the backend keeps an unacknowledged message. */
export const MESSAGE_TTL_SECONDS = 24 * 60 * 60;
/** How far a client clock may be from the server's when authenticating. */
export const AUTH_MAX_SKEW_SECONDS = 60;
/** Upper bound on the encrypted body of one message, in base64url characters. */
export const MAX_CIPHERTEXT_LENGTH = 16 * 1024;
/** A person is known to the backend only by their initials: 1 to 4 letters. */
export const INITIALS_MAX_LENGTH = 4;
/**
 * How long an invitation code can be accepted, by default. A backend setting
 * (`Deps.invitationTtlSeconds`); local runs may change it, within the maximum below.
 */
export const INVITATION_TTL_SECONDS = 20;
/** An invitation is a bearer secret: it must stay short-lived, whatever the setting. */
export const INVITATION_TTL_MAX_SECONDS = 300;
/**
 * How long a file link lasts, by default: an upload link from when it is given, and a
 * download link too — never past the file's own end. A file lasts as long as a message
 * may wait (MESSAGE_TTL_SECONDS), so a receiver who is offline can still get it; its
 * links are short, because a link handed out cannot be taken back (D22, D24). A backend
 * setting (`Deps.fileLinkTtlSeconds`); local runs may change it, within the maximum below.
 */
export const FILE_LINK_TTL_SECONDS = 2 * 60;
/** A link is a bearer secret: it must stay short-lived, whatever the setting. */
export const FILE_LINK_TTL_MAX_SECONDS = 5 * 60;
/**
 * How long a download link lasts: shorter than an upload link, because it is used at once
 * — a storage checks a link when a download starts, not while it runs — and until it
 * expires it can be used any number of times, by anyone holding it (D27).
 */
export const FILE_DOWNLOAD_LINK_TTL_SECONDS = 30;
/**
 * The most download links one receiver is given for one file: one, and two more for a
 * download that failed. Without it, a receiver could ask for links without end, and every
 * download is paid for (D27).
 */
export const FILE_DOWNLOAD_LINKS_MAX = 3;
/** The largest file: S3's limit on a single PUT, 5 GiB. */
export const FILE_MAX_BYTES = 5 * 1024 ** 3;
/**
 * The most receivers one upload can be for: one file, encrypted once, shared (D24). Kept
 * well under the 100 items of a DynamoDB transaction, which records them all at once.
 */
export const FILE_MAX_RECEIVERS = 50;
/**
 * The most message ids one read receipt names (D26). A receipt with more is sent as
 * several; this many, at the longest id, stays well under MAX_CIPHERTEXT_LENGTH.
 */
export const READ_MAX_IDS = 100;
/**
 * The most people in one group, the creator included (D28). One more than a file can be
 * uploaded for (FILE_MAX_RECEIVERS, D24): a file for a whole group is everyone but its
 * sender, so it always fits one `upload_link`. A group invitation lists everyone, and
 * stays far under MAX_CIPHERTEXT_LENGTH at this size.
 */
export const GROUP_MAX_MEMBERS = FILE_MAX_RECEIVERS + 1;
/**
 * The fewest people in a group, the creator included: the creator and two invitees (D28).
 * With one invitee it would only be a conversation.
 */
export const GROUP_MIN_MEMBERS = 3;

const base64url = /^[A-Za-z0-9_-]+$/;

/** A device's identity: its Ed25519 public key, 32 bytes, base64url without padding. */
export const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export type DeviceId = z.infer<typeof DeviceIdSchema>;

/**
 * Initials: 1 to 4 letters A–Z, upper case. Letters only, so that a label such as `PC2`
 * (D13) always reads as initials followed by a number; A–Z only, so that two labels that
 * look the same are the same. Clients upper-case what the person typed.
 */
export const InitialsSchema = z.string().regex(new RegExp(`^[A-Z]{1,${INITIALS_MAX_LENGTH}}$`));
export type Initials = z.infer<typeof InitialsSchema>;

/**
 * Names an invitation on the backend: a hash of the invitation's key, 32 bytes,
 * base64url. The backend never sees the key, the secret in the code, or the proximity
 * value the key is bound to (D1, D18).
 */
export const InvitationTokenIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** The invitee's proof that it holds the invitation's secret: 32 bytes, base64url. */
export const InvitationMacSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Names a file: 32 random bytes, base64url, chosen by the backend (D22). */
export const FileIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** The size of an encrypted file, in bytes. */
export const FileSizeSchema = z.number().int().min(1).max(FILE_MAX_BYTES);
/** A file's key, or its check value: 32 bytes, base64url (D23). */
const FileSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** No control characters: a name is shown, and a receiver may save under it. */
const DisplayText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001f\u007f]*$/);

/**
 * A file sent with a message: everything its receiver needs to get it — steps 4 to 6 of
 * D23. Inside the encrypted payload, never seen by the backend. The name and type are the
 * sender's to give; a receiver saving the file must not trust the name as a path.
 */
export const FileAttachmentSchema = z.object({
  /** the file id the backend gave the sender: the receiver asks for a link with it */
  id: FileIdSchema,
  /** the file's own key */
  key: FileSecretSchema,
  /** says which encrypted file the key is for */
  check: FileSecretSchema,
  /** the file's size, decrypted, in bytes */
  size: z.number().int().min(0).max(FILE_MAX_BYTES),
  name: DisplayText(255).optional(),
  /** a media type, such as image/png */
  type: DisplayText(127).optional(),
});
export type FileAttachment = z.infer<typeof FileAttachmentSchema>;

/**
 * How a message or a group notice names the group it is about (D29): `groupMemberTag(creator,
 * id, creator)` — a hash of the group's creator and id, 32 bytes, base64url. Every member can
 * make it, nobody else can read anything from it, and it does not carry the creator's device id.
 */
export const GroupRefSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export type GroupRef = z.infer<typeof GroupRefSchema>;

/** Names a message: chosen by the backend when it accepts it, and shown to both sides. */
export const MessageIdSchema = z.string().min(1).max(64);

export const CiphertextSchema = z.string().min(1).max(MAX_CIPHERTEXT_LENGTH).regex(base64url);

/** What the backend stores and relays. It can read every field except `ciphertext`. */
export const EnvelopeSchema = z.object({
  id: MessageIdSchema,
  from: DeviceIdSchema,
  to: DeviceIdSchema,
  ciphertext: CiphertextSchema,
  /** epoch seconds, set by the backend */
  sentAt: z.number().int(),
  /**
   * epoch seconds, set by the backend; readers must ignore anything past this. Absent
   * only on a message sent `lasting` — a read receipt — which waits until its receiver
   * acknowledges it, however long that takes (D26).
   */
  expiresAt: z.number().int().optional(),
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

/**
 * A message a person wrote: what is inside `ciphertext` once decrypted. A message may
 * carry a file (D24); a client that does not know `file` ignores it and shows the text.
 * `type` is left out: a message written before read receipts is still one.
 */
export const MessagePayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('message').optional(),
  text: z.string(),
  file: FileAttachmentSchema.optional(),
  /**
   * The group this message was said in (D29): a context, not a permission. A message is
   * encrypted for one receiver, as ever; this only says "it happened within that group", and
   * the receiver shows it so if it is in that group too. Never checked again after the group
   * is created, and a message still waiting when the group is gone is delivered all the same.
   * A client that does not know `group` ignores it and shows the text.
   */
  group: GroupRefSchema.optional(),
});
export type MessagePayload = z.infer<typeof MessagePayloadSchema>;

/**
 * A read receipt (D26): "I have seen these messages you sent me" — their ids, as the
 * backend gave them. Sent by the reader's device to the messages' sender, encrypted like
 * any message, in a `send` marked `lasting`, so that it waits for the sender however long
 * they are away. The backend cannot read it, nor which messages it names. The sender
 * believes it only for ids it recorded sending to that very reader (D26). Never answered
 * with a receipt of its own.
 */
export const ReadPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('read'),
  ids: z
    .array(MessageIdSchema)
    .min(1)
    .max(READ_MAX_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'each id once'),
});
export type ReadPayload = z.infer<typeof ReadPayloadSchema>;

/**
 * A file receipt (D26): "I have downloaded the files these messages you sent me carried"
 * — the ids of the messages, each its own to this receiver, never the file's id or
 * anything made with its key: a file's key is shared by everyone it was sent to, so only
 * the receiver's own message can say who has it. Sent like a read receipt — encrypted by
 * the receiver for the sender alone, `lasting` — and believed, like one, only for a
 * message recorded as sent to that very receiver, carrying a file, once.
 */
export const DownloadedPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('downloaded'),
  ids: z
    .array(MessageIdSchema)
    .min(1)
    .max(READ_MAX_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'each id once'),
});
export type DownloadedPayload = z.infer<typeof DownloadedPayloadSchema>;

/**
 * Names a group: 16 random bytes, base64url, chosen by the creator's device. The backend
 * has no group, so it chooses nothing and never sees this. Only unique among the groups of
 * one creator: a group is known by its creator and this id together (D28).
 */
export const GroupIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export type GroupId = z.infer<typeof GroupIdSchema>;

/**
 * How a group invitation names a member: a hash of the group and the member's device id
 * (`groupMemberTag`, tc-crypto), 32 bytes, base64url — never the device id itself. Only a
 * device that already knows that member can tell who it is, so an invitation does not
 * introduce anyone to anyone (D28).
 */
export const GroupMemberTagSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * A group invitation (D28): "I am making a group with these people; will you join?" Sent
 * by the creator's device to each invitee, encrypted like any message, in an ordinary
 * `send` — the backend cannot tell it from a message, and has no idea a group exists. It
 * waits like a message and expires with it (D8). It is recorded as an invitation sent, to
 * be believed seen (D28), and never as read (D26).
 *
 * A group has no name in the protocol: each member's device makes it of the members'
 * names, as that device calls them (D28).
 *
 * `members` is everyone, the creator and the invitee included, by tag, in the order the
 * creator gave: the creator, then the invitees. The invitee joins
 * only if it knows everybody — every tag but its own is that of one of its own contacts —
 * and it alone can tell.
 */
export const GroupInvitePayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('group_invite'),
  id: GroupIdSchema,
  members: z
    .array(GroupMemberTagSchema)
    .min(GROUP_MIN_MEMBERS)
    .max(GROUP_MAX_MEMBERS)
    .refine((members) => new Set(members).size === members.length, 'each member once'),
});
export type GroupInvitePayload = z.infer<typeof GroupInvitePayloadSchema>;

/**
 * An invitee's answer to a group invitation (D28), sent by its device to the creator's,
 * encrypted like any message, in an ordinary `send` — the backend cannot tell it from one.
 * It names the group by the id the creator chose, and says one of three things:
 * - `cannot_join`: the invitee has not met everyone else in the group, so the group cannot
 *   be made of people who have all met each other. Sent automatically, by the device, as
 *   soon as it has looked at its own contacts; it names nobody, not even who the invitee
 *   has not met. A fact, not a choice.
 * - `join`: the person said yes — after it was shown the invitation, on a device that
 *   could see it could join.
 * - `decline`: the person said no. A choice, and the creator is told it as one: all or
 *   nothing, the group then cannot be created.
 * Not `lasting`: it expires with the invitation (D8). The creator believes an answer only
 * from a contact it invited to that group, the first from each, once (D28).
 */
export const GroupAnswerPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('group_answer'),
  id: GroupIdSchema,
  answer: z.enum(['cannot_join', 'join', 'decline']),
});
export type GroupAnswerPayload = z.infer<typeof GroupAnswerPayloadSchema>;

/**
 * An invitation receipt (D28): "the person has seen these group invitations you sent me" —
 * the ids of the *messages* that carried them, each its own to this invitee, never the
 * group's id: it is the third kind of receipt, after read and downloaded (D26), and follows
 * their rules. Sent by the invitee's device when the person says they saw it, encrypted for
 * the creator alone in an ordinary `send`. Unlike those two it is not `lasting`: an
 * invitation lives a day, so a receipt that waits longer is of no use. The creator
 * believes it only for a message it recorded as an invitation sent to that very invitee,
 * once.
 */
export const GroupSeenPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('group_seen'),
  ids: z
    .array(MessageIdSchema)
    .min(1)
    .max(READ_MAX_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'each id once'),
});
export type GroupSeenPayload = z.infer<typeof GroupSeenPayloadSchema>;

/**
 * How a group ends for its members, said by its creator's device to each of them (D28):
 * - `created`: every invitee joined, so the group exists. It carries the list the creator
 *   made the group of — the same tags as the invitation — which a member compares with the
 *   invitation it joined, and ignores the message if they differ.
 * - `cancelled`: the group cannot be created — someone could not join, or declined, or
 *   could not be asked, or stopped being a contact. Sent to every invitee who does not
 *   know it already, so that those who joined are not left waiting.
 * Encrypted for each member alone, in an ordinary `send`, not `lasting`. A member believes
 * it only from the creator of an invitation it holds, once; `created` only if it joined.
 */
export const GroupResultPayloadSchema = z.discriminatedUnion('result', [
  z.object({
    v: z.literal(1),
    type: z.literal('group_result'),
    id: GroupIdSchema,
    result: z.literal('created'),
    members: z.array(GroupMemberTagSchema).min(GROUP_MIN_MEMBERS).max(GROUP_MAX_MEMBERS),
  }),
  z.object({ v: z.literal(1), type: z.literal('group_result'), id: GroupIdSchema, result: z.literal('cancelled') }),
]);
export type GroupResultPayload = z.infer<typeof GroupResultPayloadSchema>;

/**
 * A member leaves a group, or is taken out of it (D28): said, to each of the others, by the
 * device that made the change — encrypted for each alone, in an ordinary `send`, not `lasting`.
 * - Without `member`: **the sender leaves**. What a member does when it removes a contact it
 *   shares the group with (D21): it goes, and the others drop it from the group's list.
 * - With `member`, a tag made as an invitation's are (`groupMemberTag`): **the creator took
 *   that member out**. What the creator does when it removes a contact it shares the group
 *   with: the contact goes, not the creator. Believed only from the group's creator.
 * The one taken out is not told: the creator is no longer its contact (D21).
 */
export const GroupExitPayloadSchema = z
  .object({
    v: z.literal(1),
    type: z.literal('group_exit'),
    id: GroupIdSchema,
    member: GroupMemberTagSchema.optional(),
    /** The creator deleted the group, for everyone (D29). Believed only from its creator; not with `member`. */
    deleted: z.literal(true).optional(),
  })
  .refine((exit) => !(exit.deleted && exit.member !== undefined), 'a group is deleted, or a member taken out');
export type GroupExitPayload = z.infer<typeof GroupExitPayloadSchema>;

/**
 * A member's check of the group at its creation (D29): "this is the list I accepted" — a
 * fingerprint of it (`groupFingerprint`, tc-crypto). Sent once, by each member's device to
 * every other member's, when the group is created, encrypted for each. The creator gave each
 * invitee a list of its own, and nothing else could show that they are the same list: the
 * members compare it among themselves. One whose fingerprint is not the same is in another
 * group than the one it is told of, and the group is left on both sides. Never sent again,
 * and not carried by the messages the group sends afterwards.
 * - `reply`: this was sent in answer to a confirmation from someone this device did not list
 *   — so that one learns that its list and this one's differ. Never answered in turn.
 */
export const GroupConfirmPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('group_confirm'),
  group: GroupRefSchema,
  fingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  reply: z.literal(true).optional(),
});
export type GroupConfirmPayload = z.infer<typeof GroupConfirmPayloadSchema>;

/**
 * What is inside `ciphertext` once decrypted: a message, a read receipt, a file receipt,
 * a group invitation, an answer to one, a receipt for one, how the group ended, a member
 * leaving it, the group deleted, or a member's check of the group. Never seen by the backend. A client written
 * before receipts cannot read a receipt, nor one before groups an invitation or an
 * answer: it neither shows nor acknowledges it, and it waits on the backend (D26, D28).
 */
export const PayloadSchema = z.union([
  ReadPayloadSchema,
  DownloadedPayloadSchema,
  GroupInvitePayloadSchema,
  GroupAnswerPayloadSchema,
  GroupSeenPayloadSchema,
  GroupResultPayloadSchema,
  GroupExitPayloadSchema,
  GroupConfirmPayloadSchema,
  MessagePayloadSchema,
]);
export type Payload = z.infer<typeof PayloadSchema>;

/** Client → server frames. `action` is also the API Gateway route selection key. */
export const ClientActionSchema = z.discriminatedUnion('action', [
  /**
   * "Deliver this to `to`." Only to a contact: anyone else is refused with
   * `not_a_contact`, and nothing is stored (D19). A message waits at most
   * MESSAGE_TTL_SECONDS (D8) — except with `lasting`, which keeps it until `to`
   * acknowledges it, however long: what read receipts are sent with (D26). The answer is
   * the same either way.
   */
  z.object({
    action: z.literal('send'),
    to: DeviceIdSchema,
    ciphertext: CiphertextSchema,
    lasting: z.literal(true).optional(),
  }),
  /**
   * "I have this message; delete it." Only the receiver can delete a message. There is no
   * answer, whether or not the message existed, and the sender is never told (D9, D14).
   */
  z.object({ action: z.literal('ack'), messageId: MessageIdSchema }),
  /**
   * "Send me what is waiting for me." Sent by a device right after connecting: the
   * backend answers with one `message` event per unexpired message addressed to it,
   * oldest first, and nothing else. It is a frame rather than something the backend
   * does on connect because API Gateway cannot post to a connection during `$connect`.
   */
  z.object({ action: z.literal('fetch') }),
  /**
   * "Take back what I sent to `to` that has not been delivered yet": the one message
   * `messageId`, or, without it, all of them. Only the sender's own messages, and only
   * until the backend starts handing one to its receiver. Never a read receipt — a
   * message sent `lasting` — by id or with the rest: having read cannot be taken back
   * (D26). There is no answer, whatever was or was not deleted: anything else would tell
   * the sender whether the receiver got it (D14, D17).
   */
  z.object({
    action: z.literal('unsend'),
    to: DeviceIdSchema,
    messageId: MessageIdSchema.optional(),
  }),
  /**
   * "I am showing an invitation; hold it for a short while." The inviter is taken from the
   * connection. The backend answers `invited` with how long the invitation lasts (D18).
   */
  z.object({ action: z.literal('invite'), tokenId: InvitationTokenIdSchema, initials: InitialsSchema }),
  /**
   * "I accept `inviter`'s invitation `tokenId`." The invitee is taken from the connection.
   * `mac` proves to the inviter that the invitee held the key — the code and the
   * proximity value — and that the backend did not change the invitee or its initials.
   * The backend makes the two contacts and answers `accepted`, or answers
   * `invitation_invalid` whatever the reason (D18).
   */
  z.object({
    action: z.literal('accept'),
    tokenId: InvitationTokenIdSchema,
    inviter: DeviceIdSchema,
    initials: InitialsSchema,
    mac: InvitationMacSchema,
  }),
  /**
   * "`contact` and I are no longer contacts." For both of us, at once: the backend deletes
   * the two records and every message still waiting between us, answers `removed`, and
   * tells both our devices (`contact_removed`). If we were not contacts it does nothing and
   * tells nobody. The same answer whether or not we were
   * contacts (D5).
   */
  z.object({ action: z.literal('remove'), contact: DeviceIdSchema }),
  /**
   * "Who are my contacts, as far as you know?" Answered with `contacts`. A device uses the
   * answer only to drop contacts the backend no longer has — never to add one (D20).
   */
  z.object({ action: z.literal('contacts') }),
  /**
   * "I want to send the people in `to` a file of `size` bytes" — one upload, however many
   * receivers (D24). Only to contacts: if any is not one, the whole request is refused
   * with `not_a_contact` (D19). The backend answers `upload_link`: a new file id and a
   * link to PUT the encrypted file to, taking at most `size` bytes. The sender is taken
   * from the connection. Each receiver can download the file until it says it has it
   * (`file_ack`), or the file expires — as long as a message may wait.
   */
  z.object({
    action: z.literal('upload_link'),
    to: z
      .array(DeviceIdSchema)
      .min(1)
      .max(FILE_MAX_RECEIVERS)
      .refine((to) => new Set(to).size === to.length, 'each receiver once'),
    size: FileSizeSchema,
  }),
  /**
   * "Give me a link to download file `fileId`." Only the device the file was sent to,
   * while the sender is still its contact and the file has not expired; otherwise
   * `file_invalid`, whatever the reason. Answered `download_link`. The file id reaches
   * the receiver some other way than the backend — by hand, for now (D22).
   */
  z.object({ action: z.literal('download_link'), fileId: FileIdSchema }),
  /**
   * "I have file `fileId`: I will not download it again." Sent by a receiver once it has
   * the file, as `ack` is for a message (D9). From then on it gets no download link for
   * it; once every receiver has sent this, the file is deleted (D24). Answered
   * `file_acked`, the same whether or not there was anything to release; the sender is
   * never told (D14).
   */
  z.object({ action: z.literal('file_ack'), fileId: FileIdSchema }),
]);
export type ClientAction = z.infer<typeof ClientActionSchema>;

/**
 * `invitation_invalid`: unknown (which includes a code accepted from somewhere else than
 * beside the inviter), expired, already accepted, or not that inviter's. Which of these
 * is never said.
 * `not_a_contact`: a message, or a file, to someone who is not a contact of the sender (D19).
 * `file_invalid`: a download link for a file that is unknown, expired, not sent to this
 * device, from someone no longer its contact, or that this device was already given
 * FILE_DOWNLOAD_LINKS_MAX links for. Which of these is never said.
 * `files_unavailable`: this backend has nowhere to keep files.
 */
export type ErrorCode =
  | 'bad_request'
  | 'unknown_connection'
  | 'invitation_invalid'
  | 'not_a_contact'
  | 'file_invalid'
  | 'files_unavailable';

/**
 * Server → client frames.
 *
 * A sender is told only that the backend accepted a message. Nothing here may reveal
 * whether the receiver is connected, has received the message, or has read it. That a
 * message was read is said by the reader's own device, to the sender's, inside an
 * encrypted message the backend keeps until collected but cannot read (D26).
 */
export type ServerEvent =
  | { type: 'message'; envelope: Envelope }
  | { type: 'sent'; messageId: string }
  /** Answer to `invite`: the invitation can be accepted for `expiresIn` seconds from now. */
  | { type: 'invited'; tokenId: string; expiresIn: number }
  /**
   * Answer to `accept`: the invitation was yours, and you and the inviter are now
   * contacts; here are the inviter's initials.
   */
  | { type: 'accepted'; inviter: DeviceId; initials: Initials }
  /**
   * To the inviter's connections: someone accepted invitation `tokenId`, and is now a
   * contact. The inviter checks `mac` with the invitation's key before believing any of it.
   */
  | { type: 'invitee'; tokenId: string; invitee: DeviceId; initials: Initials; mac: string }
  /** Answer to `remove`: you and `contact` are not contacts (any more). */
  | { type: 'removed'; contact: DeviceId }
  /**
   * To every connection of both sides of a removed contact: `contact` is no longer one of
   * yours. Sent to the one removed too — their device must drop it — but never shown to
   * them as news (D5).
   */
  | { type: 'contact_removed'; contact: DeviceId }
  /** Answer to `contacts`: the device ids the backend has as this device's contacts. */
  | { type: 'contacts'; contacts: DeviceId[] }
  /**
   * Answer to `upload_link`: PUT the encrypted file, at most `size` bytes, to `url`
   * within `expiresIn` seconds (D22).
   */
  | { type: 'upload_link'; fileId: string; to: DeviceId[]; size: number; url: string; expiresIn: number }
  /**
   * Answer to `download_link`: GET file `fileId`, sent by `from`, at `url` within
   * `expiresIn` seconds. It answers 404 until the sender has uploaded it, and once
   * everyone it was sent to has it.
   */
  | { type: 'download_link'; fileId: string; from: DeviceId; size: number; url: string; expiresIn: number }
  /** Answer to `file_ack`: you will get no download link for `fileId` again. */
  | { type: 'file_acked'; fileId: string }
  | { type: 'error'; code: ErrorCode };

// ---- authentication -------------------------------------------------------
// A client proves it holds the private key of its device id by signing
// `authSigningString(deviceId, ts)`. The proof travels as `deviceId.ts.signature`.

export interface AuthToken {
  deviceId: DeviceId;
  /** epoch seconds on the client's clock */
  ts: number;
  /** Ed25519 signature, 64 bytes, base64url without padding */
  sig: string;
}

export function authSigningString(deviceId: DeviceId, ts: number): string {
  return `tc-auth-v1:${deviceId}:${ts}`;
}

export function formatAuthToken(token: AuthToken): string {
  return `${token.deviceId}.${token.ts}.${token.sig}`;
}

export function parseAuthToken(raw: string): AuthToken | undefined {
  const parts = raw.split('.');
  if (parts.length !== 3) return undefined;
  const [deviceId, tsRaw, sig] = parts;
  if (!DeviceIdSchema.safeParse(deviceId).success) return undefined;
  if (!/^\d{1,12}$/.test(tsRaw)) return undefined;
  if (!/^[A-Za-z0-9_-]{86}$/.test(sig)) return undefined;
  return { deviceId, ts: Number(tsRaw), sig };
}
