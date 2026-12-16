import { describe, expect, it } from 'vitest';
import {
  ClientActionSchema,
  EnvelopeSchema,
  FILE_LINK_TTL_MAX_SECONDS,
  FILE_LINK_TTL_SECONDS,
  FILE_MAX_BYTES,
  FILE_MAX_RECEIVERS,
  MAX_CIPHERTEXT_LENGTH,
  MessagePayloadSchema,
  PayloadSchema,
  READ_MAX_IDS,
  ReadPayloadSchema,
  DownloadedPayloadSchema,
  GROUP_MAX_MEMBERS,
  GROUP_MIN_MEMBERS,
  GroupAnswerPayloadSchema,
  GroupInvitePayloadSchema,
  GroupResultPayloadSchema,
  GroupSeenPayloadSchema,
  formatAuthToken,
  InitialsSchema,
  MESSAGE_TTL_SECONDS,
  parseAuthToken,
} from '../src';

const deviceId = 'A'.repeat(43);
const sig = 'b'.repeat(86);

describe('ClientActionSchema', () => {
  it('accepts a send frame', () => {
    const frame = { action: 'send', to: deviceId, ciphertext: 'abc_-123' };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
  });

  it('accepts an ack frame', () => {
    expect(ClientActionSchema.safeParse({ action: 'ack', messageId: 'm1' }).success).toBe(true);
  });

  it('accepts an unsend frame, for one message or for all', () => {
    const one = { action: 'unsend', to: deviceId, messageId: 'm1' };
    const all = { action: 'unsend', to: deviceId };
    expect(ClientActionSchema.parse(one)).toEqual(one);
    expect(ClientActionSchema.parse(all)).toEqual(all);
  });

  it('accepts a fetch frame', () => {
    expect(ClientActionSchema.parse({ action: 'fetch' })).toEqual({ action: 'fetch' });
  });

  const tokenId = 'T'.repeat(43);
  const mac = 'M'.repeat(43);

  it('accepts an invite frame', () => {
    const frame = { action: 'invite', tokenId, initials: 'AZ' };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
  });

  it('accepts an accept frame', () => {
    const frame = { action: 'accept', tokenId, inviter: deviceId, initials: 'BB', mac };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
  });

  it.each([
    ['invite without initials', { action: 'invite', tokenId }],
    ['invite with bad initials', { action: 'invite', tokenId, initials: 'az' }],
    ['invite with a short token id', { action: 'invite', tokenId: 'abc', initials: 'AZ' }],
    ['accept without a MAC', { action: 'accept', tokenId, inviter: deviceId, initials: 'BB' }],
    ['accept with a bad inviter', { action: 'accept', tokenId, inviter: 'short', initials: 'BB', mac }],
    ['accept with bad initials', { action: 'accept', tokenId, inviter: deviceId, initials: 'B2', mac }],
  ])('rejects %s', (_label, frame) => {
    expect(ClientActionSchema.safeParse(frame).success).toBe(false);
  });

  const fileId = 'F'.repeat(43);

  it('accepts an upload_link frame: contacts and a size, and nothing says who sends', () => {
    const frame = { action: 'upload_link', to: [deviceId, 'B'.repeat(43)], size: 2048 };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
    // The sender is the connection's: a "from" in the frame is dropped, never used.
    expect(ClientActionSchema.parse({ ...frame, from: 'B'.repeat(43) })).toEqual(frame);
  });

  it('accepts a download_link frame: a file id, and nothing says who asks', () => {
    const frame = { action: 'download_link', fileId };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
  });

  it('takes file sizes from one byte to 5 GiB, S3’s limit for one upload', () => {
    expect(FILE_MAX_BYTES).toBe(5 * 1024 ** 3);
    for (const size of [1, FILE_MAX_BYTES]) {
      expect(ClientActionSchema.safeParse({ action: 'upload_link', to: [deviceId], size }).success).toBe(true);
    }
  });

  it('takes one to fifty receivers for one upload', () => {
    expect(FILE_MAX_RECEIVERS).toBe(50);
    const receivers = Array.from({ length: 50 }, (_, i) => String(i).padStart(43, 'R'));
    expect(ClientActionSchema.safeParse({ action: 'upload_link', to: receivers, size: 1 }).success).toBe(true);
  });

  it('gives file links two minutes by default, five at most: a file itself lasts as long as a message', () => {
    expect(FILE_LINK_TTL_SECONDS).toBe(120);
    expect(FILE_LINK_TTL_MAX_SECONDS).toBe(300);
    expect(MESSAGE_TTL_SECONDS).toBe(24 * 60 * 60);
  });

  it('accepts a file_ack frame: a file id, and nothing says who has it', () => {
    const frame = { action: 'file_ack', fileId };
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
    expect(ClientActionSchema.safeParse({ action: 'file_ack', fileId: 'short' }).success).toBe(false);
  });

  it.each([
    ['upload_link without a size', { action: 'upload_link', to: [deviceId] }],
    ['upload_link of no bytes', { action: 'upload_link', to: [deviceId], size: 0 }],
    ['upload_link of a negative size', { action: 'upload_link', to: [deviceId], size: -1 }],
    ['upload_link of part of a byte', { action: 'upload_link', to: [deviceId], size: 10.5 }],
    ['upload_link over 5 GiB', { action: 'upload_link', to: [deviceId], size: 5 * 1024 ** 3 + 1 }],
    ['upload_link with the size as text', { action: 'upload_link', to: [deviceId], size: '2048' }],
    ['upload_link to a bad receiver', { action: 'upload_link', to: ['short'], size: 10 }],
    ['upload_link to nobody', { action: 'upload_link', size: 10 }],
    ['upload_link to an empty list', { action: 'upload_link', to: [], size: 10 }],
    ['upload_link to someone twice', { action: 'upload_link', to: [deviceId, deviceId], size: 10 }],
    ['upload_link to one, not in a list', { action: 'upload_link', to: deviceId, size: 10 }],
    ['upload_link to 51', { action: 'upload_link', to: Array.from({ length: 51 }, (_, i) => String(i).padStart(43, 'R')), size: 1 }],
    ['download_link without a file id', { action: 'download_link' }],
    ['download_link with a short file id', { action: 'download_link', fileId: 'abc' }],
    ['download_link with a path for a file id', { action: 'download_link', fileId: `../${'a'.repeat(40)}` }],
  ])('rejects %s', (_label, frame) => {
    expect(ClientActionSchema.safeParse(frame).success).toBe(false);
  });

  it.each([
    ['unknown action', { action: 'delete', to: deviceId }],
    ['device id of the wrong length', { action: 'send', to: 'short', ciphertext: 'abc' }],
    ['ciphertext that is not base64url', { action: 'send', to: deviceId, ciphertext: 'a b' }],
    ['empty ciphertext', { action: 'send', to: deviceId, ciphertext: '' }],
    ['oversized ciphertext', { action: 'send', to: deviceId, ciphertext: 'a'.repeat(16 * 1024 + 1) }],
    ['not an object', 'send'],
    ['unsend without a receiver', { action: 'unsend', messageId: 'm1' }],
    ['unsend to a bad receiver', { action: 'unsend', to: 'short' }],
    ['unsend with an empty message id', { action: 'unsend', to: deviceId, messageId: '' }],
  ])('rejects %s', (_label, frame) => {
    expect(ClientActionSchema.safeParse(frame).success).toBe(false);
  });
});

describe('auth token', () => {
  it('round-trips', () => {
    const token = { deviceId, ts: 1_800_000_000, sig };
    expect(parseAuthToken(formatAuthToken(token))).toEqual(token);
  });

  it.each([
    ['two parts', `${deviceId}.123`],
    ['bad device id', `nope.123.${sig}`],
    ['non-numeric time', `${deviceId}.12a.${sig}`],
    ['short signature', `${deviceId}.123.abc`],
    ['empty', ''],
  ])('rejects %s', (_label, raw) => {
    expect(parseAuthToken(raw)).toBeUndefined();
  });
});

describe('initials', () => {
  it.each(['A', 'AZ', 'PC', 'ABCD'])('accepts %j', (initials) => {
    expect(InitialsSchema.parse(initials)).toBe(initials);
  });

  it.each([
    ['empty', ''],
    ['five letters', 'ABCDE'],
    ['lower case', 'az'],
    ['a digit, which would read as a label (D13)', 'PC2'],
    ['a space', 'A Z'],
    ['a letter outside A–Z', 'É'],
    ['a look-alike from another script', 'А'], // Cyrillic
  ])('rejects %s', (_label, initials) => {
    expect(InitialsSchema.safeParse(initials).success).toBe(false);
  });
});

describe('PayloadSchema: what a message says, inside its encryption', () => {
  const key = 'K'.repeat(43);
  const attachment = { id: 'F'.repeat(43), key, check: 'C'.repeat(43), size: 300000, name: 'photo.png', type: 'image/png' };

  it('is text, as before — a message without a file is unchanged', () => {
    expect(PayloadSchema.parse({ v: 1, text: 'hi' })).toEqual({ v: 1, text: 'hi' });
  });

  it('can carry a file: its id, key, check value, size, and a name and type if given', () => {
    expect(PayloadSchema.parse({ v: 1, text: '', file: attachment })).toEqual({ v: 1, text: '', file: attachment });
    const bare = { id: attachment.id, key, check: attachment.check, size: 0 };
    expect(MessagePayloadSchema.parse({ v: 1, text: 'x', file: bare }).file).toEqual(bare);
  });

  it.each([
    ['a short key', { key: 'short' }],
    ['a check that is not base64url', { check: '!'.repeat(43) }],
    ['a bad file id', { id: '../etc/passwd' }],
    ['a negative size', { size: -1 }],
    ['a size over 5 GiB', { size: 5 * 1024 ** 3 + 1 }],
    ['an empty name', { name: '' }],
    ['a name with a newline', { name: 'a\nb' }],
    ['a name with an escape character', { name: 'a\u001b[31mred' }],
    ['a name too long', { name: 'a'.repeat(256) }],
  ])('refuses a file with %s', (_label, change) => {
    expect(PayloadSchema.safeParse({ v: 1, text: '', file: { ...attachment, ...change } }).success).toBe(false);
  });

  it('lets an older client read the text of a message with a file: it drops what it does not know', () => {
    const older = MessagePayloadSchema.pick({ v: true, text: true });
    expect(older.parse({ v: 1, text: 'see attached', file: attachment })).toEqual({ v: 1, text: 'see attached' });
  });
});

describe('a read receipt, inside its encryption (D26)', () => {
  const ids = ['0b6e5c1a-6f0e-4d43-9a4e-2f1f5d0c7a11', '5c3d2b7e-1a9f-4e2c-8b6d-7e4f3a2c1b00'];

  it('names the messages read, by id, and is told apart from a message by its type', () => {
    const receipt = { v: 1, type: 'read', ids };
    expect(PayloadSchema.parse(receipt)).toEqual(receipt);
    expect(ReadPayloadSchema.safeParse(receipt).success).toBe(true);
    expect(MessagePayloadSchema.safeParse(receipt).success).toBe(false);
  });

  it('leaves a message as it was: no type, or the type "message"', () => {
    expect(PayloadSchema.parse({ v: 1, text: 'hi' })).toEqual({ v: 1, text: 'hi' });
    expect(PayloadSchema.parse({ v: 1, type: 'message', text: 'hi' })).toEqual({ v: 1, type: 'message', text: 'hi' });
    expect(ReadPayloadSchema.safeParse({ v: 1, text: 'hi' }).success).toBe(false);
  });

  it.each([
    ['no ids', { ids: [] }],
    ['an empty id', { ids: [''] }],
    ['an id too long', { ids: ['x'.repeat(65)] }],
    ['the same id twice', { ids: [ids[0], ids[0]] }],
    ['too many ids', { ids: Array.from({ length: READ_MAX_IDS + 1 }, (_, i) => `m${i}`) }],
    ['ids that are not strings', { ids: [1, 2] }],
    ['an unknown type', { type: 'typing' }],
  ])('refuses one with %s', (_label, change) => {
    expect(PayloadSchema.safeParse({ v: 1, type: 'read', ids, ...change }).success).toBe(false);
  });

  it('fits in one message even at the most ids, each as long as an id can be', () => {
    const longest = Array.from({ length: READ_MAX_IDS }, (_, i) => `${i}`.padStart(64, 'x'));
    const plain = JSON.stringify(ReadPayloadSchema.parse({ v: 1, type: 'read', ids: longest }));
    // nonce (24) and tag (16) added, then base64url: 4 characters for every 3 bytes
    const encrypted = Math.ceil(((new TextEncoder().encode(plain).length + 24 + 16) * 4) / 3);
    expect(encrypted).toBeLessThan(MAX_CIPHERTEXT_LENGTH);
  });
});

describe('a message asked to last (D26)', () => {
  const frame = { action: 'send', to: deviceId, ciphertext: 'abc_-123' };

  it('is a send with lasting: true — and nothing else means lasting', () => {
    expect(ClientActionSchema.parse({ ...frame, lasting: true })).toEqual({ ...frame, lasting: true });
    expect(ClientActionSchema.parse(frame)).toEqual(frame);
    for (const lasting of [false, 'yes', 1]) {
      expect(ClientActionSchema.safeParse({ ...frame, lasting }).success).toBe(false);
    }
  });

  it('is kept in an envelope without an expiry; any other envelope has one', () => {
    const envelope = { id: 'm1', from: deviceId, to: deviceId, ciphertext: 'abc', sentAt: 1 };
    expect(EnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(EnvelopeSchema.parse({ ...envelope, expiresAt: 2 })).toEqual({ ...envelope, expiresAt: 2 });
  });
});

describe('a file receipt, inside its encryption (D26)', () => {
  const ids = ['0b6e5c1a-6f0e-4d43-9a4e-2f1f5d0c7a11'];

  it('names, by id, the messages whose files were downloaded — and is neither a message nor a read receipt', () => {
    const receipt = { v: 1, type: 'downloaded', ids };
    expect(PayloadSchema.parse(receipt)).toEqual(receipt);
    expect(DownloadedPayloadSchema.safeParse(receipt).success).toBe(true);
    expect(ReadPayloadSchema.safeParse(receipt).success).toBe(false);
    expect(MessagePayloadSchema.safeParse(receipt).success).toBe(false);
    expect(DownloadedPayloadSchema.safeParse({ v: 1, type: 'read', ids }).success).toBe(false);
  });

  it('carries nothing of the file: no id, key or check is kept if sent along', () => {
    const parsed = DownloadedPayloadSchema.parse({ v: 1, type: 'downloaded', ids, fileId: 'F'.repeat(43), key: 'K'.repeat(43) });
    expect(parsed).toEqual({ v: 1, type: 'downloaded', ids });
  });

  it.each([
    ['no ids', { ids: [] }],
    ['an empty id', { ids: [''] }],
    ['an id too long', { ids: ['x'.repeat(65)] }],
    ['the same id twice', { ids: [ids[0], ids[0]] }],
    ['too many ids', { ids: Array.from({ length: READ_MAX_IDS + 1 }, (_, i) => `m${i}`) }],
  ])('refuses one with %s', (_label, change) => {
    expect(PayloadSchema.safeParse({ v: 1, type: 'downloaded', ...change }).success).toBe(false);
  });
});

describe('GroupInvitePayloadSchema (D28)', () => {
  const tag = (n: number) => `${String(n).padStart(2, '0')}`.repeat(1).padEnd(43, 'x');
  const invite = { v: 1, type: 'group_invite', id: 'g'.repeat(22), members: [tag(1), tag(2), tag(3)] };

  it('accepts an invitation, as a payload', () => {
    expect(GroupInvitePayloadSchema.parse(invite)).toEqual(invite);
    expect(PayloadSchema.parse(invite)).toEqual(invite);
  });

  it('needs the creator and two invitees at least, each once, and no more than the most', () => {
    expect(GROUP_MIN_MEMBERS).toBe(3);
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [tag(1)] }).success).toBe(false);
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [tag(1), tag(2)] }).success).toBe(false);
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [tag(1), tag(2), tag(2)] }).success).toBe(false);
    const most = Array.from({ length: GROUP_MAX_MEMBERS }, (_, i) => tag(i));
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: most }).success).toBe(true);
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [...most, tag(99)] }).success).toBe(false);
  });

  it('takes members as tags, never as anything else', () => {
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [tag(1), tag(2), 'not a tag'] }).success).toBe(false);
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, members: [tag(1), tag(2), 'x'.repeat(44)] }).success).toBe(false);
  });

  it('has no name: each device makes one of the members\' names', () => {
    expect(Object.keys(GroupInvitePayloadSchema.parse({ ...invite, name: 'Tennis' })).sort()).toEqual([
      'id',
      'members',
      'type',
      'v',
    ]);
  });

  it('takes a group id of the right shape', () => {
    expect(GroupInvitePayloadSchema.safeParse({ ...invite, id: 'short' }).success).toBe(false);
  });

  it('is not a message: it carries no text', () => {
    expect(MessagePayloadSchema.safeParse(invite).success).toBe(false);
  });

  it('fits in one message at the largest size', () => {
    const most = Array.from({ length: GROUP_MAX_MEMBERS }, (_, i) => tag(i));
    const json = JSON.stringify({ ...invite, members: most });
    // base64url of the JSON, plus the nonce and the box's tag
    expect(Math.ceil(((json.length + 16 + 24) * 4) / 3)).toBeLessThan(MAX_CIPHERTEXT_LENGTH);
  });
});

describe('GroupAnswerPayloadSchema (D28)', () => {
  const answer = { v: 1, type: 'group_answer', id: 'g'.repeat(22), answer: 'cannot_join' };

  it('accepts "cannot join" for a group, as a payload', () => {
    expect(GroupAnswerPayloadSchema.parse(answer)).toEqual(answer);
    expect(PayloadSchema.parse(answer)).toEqual(answer);
  });

  it('says nothing more: not who, not why — and nothing else is an answer', () => {
    for (const one of ['cannot_join', 'join', 'decline']) {
      expect(GroupAnswerPayloadSchema.safeParse({ ...answer, answer: one }).success).toBe(true);
    }
    expect(GroupAnswerPayloadSchema.safeParse({ ...answer, answer: 'maybe' }).success).toBe(false);
    expect(GroupAnswerPayloadSchema.safeParse({ ...answer, answer: 'created' }).success).toBe(false);
    expect(GroupAnswerPayloadSchema.safeParse({ ...answer, id: 'short' }).success).toBe(false);
    expect(GroupAnswerPayloadSchema.safeParse({ ...answer, id: undefined }).success).toBe(false);
    expect(Object.keys(GroupAnswerPayloadSchema.parse({ ...answer, members: ['x'], reason: 'y' })).sort()).toEqual([
      'answer',
      'id',
      'type',
      'v',
    ]);
  });

  it('is not a message, nor an invitation', () => {
    expect(MessagePayloadSchema.safeParse(answer).success).toBe(false);
    expect(GroupInvitePayloadSchema.safeParse(answer).success).toBe(false);
  });
});

describe('GroupSeenPayloadSchema (D28)', () => {
  const seen = { v: 1, type: 'group_seen', ids: ['m1', 'm2'] };

  it('names the messages that carried the invitations, as a payload', () => {
    expect(GroupSeenPayloadSchema.parse(seen)).toEqual(seen);
    expect(PayloadSchema.parse(seen)).toEqual(seen);
  });

  it('takes 1 to READ_MAX_IDS ids, each once', () => {
    expect(GroupSeenPayloadSchema.safeParse({ ...seen, ids: [] }).success).toBe(false);
    expect(GroupSeenPayloadSchema.safeParse({ ...seen, ids: ['m1', 'm1'] }).success).toBe(false);
    const most = Array.from({ length: READ_MAX_IDS }, (_, i) => `m${i}`);
    expect(GroupSeenPayloadSchema.safeParse({ ...seen, ids: most }).success).toBe(true);
    expect(GroupSeenPayloadSchema.safeParse({ ...seen, ids: [...most, 'more'] }).success).toBe(false);
  });

  it('is not a read receipt, nor a file receipt, nor an answer', () => {
    expect(ReadPayloadSchema.safeParse(seen).success).toBe(false);
    expect(DownloadedPayloadSchema.safeParse(seen).success).toBe(false);
    expect(GroupAnswerPayloadSchema.safeParse(seen).success).toBe(false);
    expect(GroupSeenPayloadSchema.safeParse({ ...seen, type: 'read' }).success).toBe(false);
  });
});

describe('GroupResultPayloadSchema (D28)', () => {
  const tag = (n: number) => `${String(n).padStart(2, '0')}`.padEnd(43, 'x');
  const id = 'g'.repeat(22);
  const created = { v: 1, type: 'group_result', id, result: 'created', members: [tag(1), tag(2), tag(3)] };
  const cancelled = { v: 1, type: 'group_result', id, result: 'cancelled' };

  it('says a group is created, with the list it was made of — or that it cannot be', () => {
    expect(GroupResultPayloadSchema.parse(created)).toEqual(created);
    expect(GroupResultPayloadSchema.parse(cancelled)).toEqual(cancelled);
    expect(PayloadSchema.parse(created)).toEqual(created);
    expect(PayloadSchema.parse(cancelled)).toEqual(cancelled);
  });

  it('a created group needs the list, of at least three, by tag; a cancelled one carries none', () => {
    expect(GroupResultPayloadSchema.safeParse({ ...created, members: undefined }).success).toBe(false);
    expect(GroupResultPayloadSchema.safeParse({ ...created, members: [tag(1), tag(2)] }).success).toBe(false);
    expect(GroupResultPayloadSchema.safeParse({ ...created, members: [tag(1), tag(2), 'a device id'] }).success).toBe(false);
    expect(Object.keys(GroupResultPayloadSchema.parse({ ...cancelled, members: [tag(1)] })).sort()).toEqual(['id', 'result', 'type', 'v']);
  });

  it('says nothing else: no other result, no bad id', () => {
    expect(GroupResultPayloadSchema.safeParse({ ...cancelled, result: 'declined' }).success).toBe(false);
    expect(GroupResultPayloadSchema.safeParse({ ...cancelled, id: 'short' }).success).toBe(false);
  });

  it('is not an answer, nor an invitation, nor a message', () => {
    expect(GroupAnswerPayloadSchema.safeParse(cancelled).success).toBe(false);
    expect(GroupInvitePayloadSchema.safeParse(created).success).toBe(false);
    expect(MessagePayloadSchema.safeParse(created).success).toBe(false);
  });
});

describe('a message in a group, and a member’s check of the group (D29)', () => {
  const ref = 'R'.repeat(43);
  const fingerprint = 'F'.repeat(43);

  it('a message may say which group it was said in, and is as before without', () => {
    expect(MessagePayloadSchema.safeParse({ v: 1, text: 'hi', group: ref }).success).toBe(true);
    expect(MessagePayloadSchema.parse({ v: 1, text: 'hi', group: ref }).group).toBe(ref);
    expect(MessagePayloadSchema.safeParse({ v: 1, text: 'hi' }).success).toBe(true);
    expect(MessagePayloadSchema.safeParse({ v: 1, text: 'hi', group: 'short' }).success).toBe(false);
    expect(PayloadSchema.parse({ v: 1, text: 'hi', group: ref })).toMatchObject({ text: 'hi', group: ref });
  });

  it('a check carries the group’s ref and a fingerprint, and a reply says so', () => {
    const check = { v: 1, type: 'group_confirm', group: ref, fingerprint };
    expect(PayloadSchema.parse(check)).toEqual(check);
    expect(PayloadSchema.parse({ ...check, reply: true })).toMatchObject({ reply: true });
    expect(PayloadSchema.safeParse({ ...check, reply: false }).success).toBe(false);
    expect(PayloadSchema.safeParse({ ...check, fingerprint: 'short' }).success).toBe(false);
    expect(PayloadSchema.safeParse({ v: 1, type: 'group_confirm', group: ref }).success).toBe(false);
  });

  it('a group is deleted, or a member taken out of it — not both', () => {
    const exit = { v: 1, type: 'group_exit', id: 'A'.repeat(22) };
    expect(PayloadSchema.safeParse({ ...exit, deleted: true }).success).toBe(true);
    expect(PayloadSchema.safeParse({ ...exit, member: ref }).success).toBe(true);
    expect(PayloadSchema.safeParse({ ...exit, deleted: true, member: ref }).success).toBe(false);
    expect(PayloadSchema.safeParse({ ...exit, deleted: false }).success).toBe(false);
  });
});
