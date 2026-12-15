// What a device sent, and to whom: the only thing a read receipt is believed against (D26).
import { describe, expect, it } from 'vitest';
import { memoryStorage, SENT_PAGE_RECORDS, storedSentBook, type SentRecord } from '../src';

const bob = 'B'.repeat(43);
const carol = 'C'.repeat(43);
const sent = (id: string, to = bob, sentAt = 1_800_000_000): SentRecord => ({ id, to, sentAt });

describe('what a device sent, and to whom (D26)', () => {
  it('gives back a message only to the one it was sent to — and leaves it for them otherwise', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(sent('m1', bob));
    expect(await book.take(carol, ['m1'])).toEqual([]); // carol names bob's message
    expect(await book.take(bob, ['m1'])).toEqual([sent('m1', bob)]); // bob still can
  });

  it('gives each back once: the record goes with the first that takes it', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(sent('m1'));
    expect(await book.take(bob, ['m1'])).toEqual([sent('m1')]);
    expect(await book.take(bob, ['m1'])).toEqual([]);
  });

  it('gives back nothing for ids never put, and changes nothing for them', async () => {
    const storage = memoryStorage();
    const book = storedSentBook(storage);
    await book.put(sent('m1'));
    const before = new Map(storage.values);
    expect(await book.take(bob, ['never', 'sent'])).toEqual([]);
    expect(storage.values).toEqual(before);
  });

  it('gives back what matches, in the order asked, and only that', async () => {
    const book = storedSentBook(memoryStorage());
    for (const id of ['m1', 'm2', 'm3']) await book.put(sent(id));
    await book.put(sent('c1', carol));
    expect((await book.take(bob, ['m3', 'nope', 'c1', 'm1'])).map((r) => r.id)).toEqual(['m3', 'm1']);
    expect((await book.take(bob, ['m2'])).map((r) => r.id)).toEqual(['m2']);
    expect((await book.take(carol, ['c1'])).map((r) => r.id)).toEqual(['c1']);
  });

  it('outlives the app: a new book on the same storage has what the old one had', async () => {
    const storage = memoryStorage();
    await storedSentBook(storage).put(sent('m1'));
    const later = storedSentBook(storage);
    expect(await later.take(bob, ['m1'])).toEqual([sent('m1')]);
    // …and what was taken stays taken, for the next one too
    expect(await storedSentBook(storage).take(bob, ['m1'])).toEqual([]);
  });

  it('forgets everything sent to a contact that ended, and nothing else', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(sent('m1', bob));
    await book.put(sent('c1', carol));
    await book.forget(bob);
    expect(await book.take(bob, ['m1'])).toEqual([]);
    expect(await book.take(carol, ['c1'])).toEqual([sent('c1', carol)]);
  });

  it('keeps only the most recent, forgetting the oldest a page at a time', async () => {
    const capacity = SENT_PAGE_RECORDS * 3;
    const book = storedSentBook(memoryStorage(), { capacity });
    const ids = Array.from({ length: capacity + 1 }, (_, i) => `m${i}`);
    for (const id of ids) await book.put(sent(id));
    // the first page was begun again: its eight are forgotten, the rest are all there
    const kept = (await book.take(bob, ids)).map((r) => r.id);
    expect(kept).toEqual(ids.slice(SENT_PAGE_RECORDS));
  });

  it('writes one page and a counter per message sent, whatever the capacity', async () => {
    const storage = memoryStorage();
    const writes: string[] = [];
    const set = storage.set;
    storage.set = async (key, value) => {
      writes.push(key);
      await set(key, value);
    };
    const book = storedSentBook(storage, { capacity: 1000 });
    await book.put(sent('m1'));
    await book.put(sent('m2'));
    expect(writes).toEqual(['tc.sent.page.0', 'tc.sent.head', 'tc.sent.page.0', 'tc.sent.head']);
  });

  it('keeps each stored value under 2 kB, at the longest ids, each with a file, read — what the phone’s secure storage takes', async () => {
    const storage = memoryStorage();
    const book = storedSentBook(storage, { capacity: SENT_PAGE_RECORDS });
    const ids = Array.from({ length: SENT_PAGE_RECORDS }, (_, i) => `${i}`.padStart(64, 'x'));
    for (const id of ids) await book.put({ id, to: bob, sentAt: 0xffffffff, fileId: 'F'.repeat(43) });
    await book.take(bob, ids, 'read'); // each now also says it was read
    for (const value of storage.values.values()) expect(new TextEncoder().encode(value).length).toBeLessThan(2000);
  });

  it('does one thing at a time, in the order asked: a take after a put finds it', async () => {
    const book = storedSentBook(memoryStorage());
    const put = book.put(sent('m1'));
    const taken = book.take(bob, ['m1']); // asked before the put finished
    await put;
    expect(await taken).toEqual([sent('m1')]);
  });

  it('refuses a capacity that is not a whole number, 1 or more', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => storedSentBook(memoryStorage(), { capacity: bad })).toThrow(RangeError);
  });
});

// A message that carried a file waits for two receipts: read, and downloaded (D26).
describe('what a device sent, with a file', () => {
  const withFile = (id: string, to = bob) => ({ ...sent(id, to), fileId: `file-${id}` });

  it('is given back once read and once downloaded — in either order — then forgotten', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(withFile('m1'));
    await book.put(withFile('m2'));
    expect(await book.take(bob, ['m1'], 'read')).toEqual([withFile('m1')]);
    expect(await book.take(bob, ['m1'], 'read')).toEqual([]); // once
    expect(await book.take(bob, ['m1'], 'downloaded')).toEqual([withFile('m1')]);
    expect(await book.take(bob, ['m1'], 'downloaded')).toEqual([]); // once
    expect(await book.take(bob, ['m2'], 'downloaded')).toEqual([withFile('m2')]);
    expect(await book.take(bob, ['m2'], 'read')).toEqual([withFile('m2')]);
    expect(await book.take(bob, ['m2'], 'downloaded')).toEqual([]);
  });

  it('is forgotten once both came, taking no room: the storage is back as after its page began', async () => {
    const storage = memoryStorage();
    const book = storedSentBook(storage);
    await book.put(withFile('m1'));
    await book.take(bob, ['m1'], 'downloaded');
    expect(JSON.parse(storage.values.get('tc.sent.page.0')!)[0]).toMatchObject({ id: 'm1', downloaded: true });
    await book.take(bob, ['m1'], 'read');
    expect(JSON.parse(storage.values.get('tc.sent.page.0')!)).toEqual([null]);
  });

  it('has no file to download for a message without one: a file receipt for it counts for nothing', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(sent('m1'));
    expect(await book.take(bob, ['m1'], 'downloaded')).toEqual([]);
    expect(await book.take(bob, ['m1'], 'read')).toEqual([sent('m1')]); // its reading still counts
  });

  it('gives back each receiver’s copy of a shared file only to that receiver, one by one', async () => {
    const book = storedSentBook(memoryStorage());
    const shared = 'file-shared';
    await book.put({ ...sent('to-bob', bob), fileId: shared });
    await book.put({ ...sent('to-carol', carol), fileId: shared });
    // carol names bob's copy, then her own — only her own counts
    expect(await book.take(carol, ['to-bob', 'to-carol'], 'downloaded')).toEqual([{ ...sent('to-carol', carol), fileId: shared }]);
    expect(await book.take(bob, ['to-bob'], 'downloaded')).toEqual([{ ...sent('to-bob', bob), fileId: shared }]);
  });

  it('keeps the file after a restart, still awaited, once read', async () => {
    const storage = memoryStorage();
    await storedSentBook(storage).put(withFile('m1'));
    await storedSentBook(storage).take(bob, ['m1'], 'read');
    expect(await storedSentBook(storage).take(bob, ['m1'], 'read')).toEqual([]);
    expect(await storedSentBook(storage).take(bob, ['m1'], 'downloaded')).toEqual([withFile('m1')]);
  });

  it('forgets files sent to a contact that ended, awaited or not', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(withFile('m1'));
    await book.take(bob, ['m1'], 'read');
    await book.forget(bob);
    expect(await book.take(bob, ['m1'], 'downloaded')).toEqual([]);
  });
});

// Two processes with one record: the CLI's chat, and a `send-file` run beside it.
describe('what a device sent, kept where another process writes too', () => {
  it('shared: each book sees what the other wrote since it last read — and writes after it, not over it', async () => {
    const storage = memoryStorage();
    const chat = storedSentBook(storage, { shared: true });
    const sendFile = storedSentBook(storage, { shared: true });
    await chat.put(sent('m1')); // the chat has read, and written
    await sendFile.put(sent('f1')); // then send-file, in its own process
    await chat.put(sent('m2')); // the chat again: after f1, not over it
    expect((await chat.take(bob, ['m1', 'f1', 'm2'])).map((r) => r.id)).toEqual(['m1', 'f1', 'm2']);
  });

  it('not shared — the phone’s, alone with its storage — keeps what it read, and would miss the other’s', async () => {
    const storage = memoryStorage();
    const first = storedSentBook(storage);
    const second = storedSentBook(storage);
    await first.put(sent('m1'));
    await second.put(sent('f1'));
    expect(await first.take(bob, ['f1'])).toEqual([]); // why the CLI's is shared
  });
});

describe('what a device sent, as a group invitation (D28)', () => {
  const group = 'G'.repeat(22);
  const invitation = (id: string, to = bob): SentRecord => ({ id, to, sentAt: 1_800_000_000, groupId: group });

  it('is given back once as seen, then forgotten — the third kind of receipt', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(invitation('m1'));
    expect(await book.take(bob, ['m1'], 'invitation_seen')).toEqual([invitation('m1')]);
    expect(await book.take(bob, ['m1'], 'invitation_seen')).toEqual([]);
  });

  it('is never awaited as read, nor as a file downloaded: one kind does not count for another', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(invitation('m1'));
    expect(await book.take(bob, ['m1'], 'read')).toEqual([]);
    expect(await book.take(bob, ['m1'], 'downloaded')).toEqual([]);
    expect(await book.take(bob, ['m1'], 'invitation_seen')).toHaveLength(1);
  });

  it('is not awaited as seen for an ordinary message, or one with a file', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(sent('m1'));
    await book.put({ ...sent('m2'), fileId: 'F'.repeat(43) });
    expect(await book.take(bob, ['m1', 'm2'], 'invitation_seen')).toEqual([]);
    expect((await book.take(bob, ['m1', 'm2'], 'read')).map((r) => r.id)).toEqual(['m1', 'm2']);
  });

  it('is given back only to the one it was sent to', async () => {
    const book = storedSentBook(memoryStorage());
    await book.put(invitation('m1', bob));
    expect(await book.take(carol, ['m1'], 'invitation_seen')).toEqual([]);
    expect(await book.take(bob, ['m1'], 'invitation_seen')).toEqual([invitation('m1', bob)]);
  });

  it('is forgotten with a contact that ended, and takes no room once seen', async () => {
    const storage = memoryStorage();
    const book = storedSentBook(storage);
    await book.put(invitation('m1', bob));
    await book.put(invitation('m2', carol));
    await book.forget(bob);
    expect(await book.take(bob, ['m1'], 'invitation_seen')).toEqual([]);
    expect(await book.take(carol, ['m2'], 'invitation_seen')).toHaveLength(1);
    expect(JSON.parse(storage.values.get('tc.sent.page.0')!).filter(Boolean)).toEqual([]);
  });

  it('keeps each stored value under 2 kB with a group id at the longest ids', async () => {
    const storage = memoryStorage();
    const book = storedSentBook(storage);
    for (let i = 0; i < SENT_PAGE_RECORDS; i++) await book.put({ ...invitation('x'.repeat(64) + i), to: bob });
    for (const value of storage.values.values()) expect(value.length).toBeLessThan(2000);
  });
});
