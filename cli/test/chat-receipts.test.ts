// What `cli chat` sends and prints about files (D26), on a real local server with real
// files: a file gets its own receipt once downloaded and kept, sent the way a read receipt
// is; the sender sees who has it, one receiver at a time. Each "chat" here is wired as
// `cli chat` wires it: messages printed are read, files saved are downloaded.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import { memorySentBook, MemoryContactBook, TcClient, type IncomingMessage, type SentBook } from 'tc-client';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { ChatReceipts } from '../src/chat-receipts';
import { receiveFile, sendFile } from '../src/file-transfer';

let server: LocalServer;
let dir: string;
const clients: TcClient[] = [];

beforeAll(() => init());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-chat-receipts-'));
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: join(dir, 'server') });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Person {
  name: string;
  identity: Identity;
  book: MemoryContactBook;
  sent: SentBook;
}

/** Alice, and her contacts under these labels in her list; she is AZ in theirs. */
async function people(...labels: string[]): Promise<Person[]> {
  const make = (name: string): Person => ({ name, identity: generateIdentity(), book: new MemoryContactBook(), sent: memorySentBook() });
  const alice = make('alice');
  const others = labels.map(make);
  for (const [at, other] of others.entries()) {
    server.store.addContact(alice.identity.deviceId, other.identity.deviceId);
    await alice.book.put({ deviceId: other.identity.deviceId, initials: labels[at]!, label: labels[at]! });
    await other.book.put({ deviceId: alice.identity.deviceId, initials: 'AZ', label: 'AZ' });
  }
  return [alice, ...others];
}

/**
 * A chat, as `cli chat` has it: printing, saving files, printing receipts — and, with
 * `withReceipt` (`--with-receipt`), saying what it printed and saved by itself; without,
 * only at `> seen` (`receipts.seen()`). With `{ auto: false }`, messages are only
 * collected: the test prints and saves them itself.
 */
async function chat(person: Person, { auto = true, withReceipt = true } = {}) {
  const client = new TcClient(person.identity, server.url, person.book, person.sent);
  clients.push(client);
  const lines: string[] = [];
  const messages: IncomingMessage[] = [];
  const saved: string[] = [];
  const receipts = new ChatReceipts(client, (line) => lines.push(line), { automatic: withReceipt });
  client.onMessage((m) => {
    messages.push(m);
    if (!auto) return;
    receipts.printed(m);
    if (!m.file) return;
    void receiveFile(client, m, join(dir, 'received', person.name)).then(({ path }) => {
      saved.push(path);
      receipts.saved(m);
    });
  });
  await client.connect();
  return {
    client,
    receipts,
    lines,
    messages,
    saved,
    has: () => lines.filter((line) => line.includes(' has ')),
    reads: () => lines.filter((line) => line.startsWith('> read')),
    /** As `cli chat` leaves: receipts sent first. */
    async leave() {
      await receipts.flush();
      await client.close();
      await expect.poll(() => server.store.listConnections(person.identity.deviceId)).toEqual([]);
    },
  };
}

const file = (name: string, length = 5000) => {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(Array.from({ length }, (_, i) => (i * 7) % 256)));
  return path;
};
const id = (p: Person) => p.identity.deviceId;
/** Waits for everything in flight to settle: a round trip. */
const settled = (c: { client: TcClient }) => c.client.syncContacts();
const receiptsWaitingFor = (p: Person) =>
  [...server.store.messages.values()].filter((m) => m.to === id(p) && m.expiresAt === undefined);

describe('a file, in cli chat --with-receipt, once downloaded (D26)', () => {
  it('tells the sender, by name, that they have it — after saying they read the message', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const b = await chat(bob!);
    const { attachment, messageIds } = await sendFile(a.client, [id(bob!)], file('holiday.jpg'), 'from the trip');
    for (const messageId of messageIds) a.receipts.sent(messageId, { file: attachment.name! }); // as "> file" does

    await expect.poll(() => b.saved.length).toBe(1);
    await expect.poll(a.has).toEqual(['> BB has [file: holiday.jpg]']);
    expect(a.reads()).toEqual(['> read: [file: holiday.jpg]']);
    expect(b.lines).toEqual([]); // the receiver prints no receipt of its own
  });

  it('only once the file is downloaded: a message read, a file not yet had, says read and nothing more', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    // bob's app prints, but has not downloaded yet
    const client = new TcClient(bob!.identity, server.url, bob!.book, bob!.sent);
    clients.push(client);
    const receipts = new ChatReceipts(client, () => {}, { automatic: true });
    const got: IncomingMessage[] = [];
    client.onMessage((m) => {
      got.push(m);
      receipts.printed(m);
    });
    await client.connect();
    await sendFile(a.client, [id(bob!)], file('report.pdf'));
    await expect.poll(() => a.reads()).toHaveLength(1);
    await settled(a);
    expect(a.has()).toEqual([]);

    // now it is downloaded and kept
    await receiveFile(client, got[0]!, join(dir, 'received', 'bob'));
    receipts.saved(got[0]!);
    await expect.poll(() => a.has().length).toBe(1);
    expect(a.has()[0]).toMatch(/^> BB has your file sent today at \d\d:\d\d$/); // sent with send-file: known by its time
  });

  it('sent to several, tells the sender who has it one by one, as each downloads it', async () => {
    const [alice, bob, carol, dave] = await people('BB', 'CD', 'EF');
    const a = await chat(alice!);
    const { attachment, messageIds } = await sendFile(
      a.client,
      [id(bob!), id(carol!), id(dave!)],
      file('plan.png'),
    );
    for (const messageId of messageIds) a.receipts.sent(messageId, { file: attachment.name! });

    const c = await chat(carol!); // carol first
    await expect.poll(() => c.saved.length).toBe(1);
    await expect.poll(a.has).toEqual(['> CD has [file: plan.png]']);

    const d = await chat(dave!); // then dave
    await expect.poll(() => d.saved.length).toBe(1);
    await expect.poll(a.has).toEqual(['> CD has [file: plan.png]', '> EF has [file: plan.png]']);

    await settled(a);
    expect(a.has()).toHaveLength(2); // bob has not: nobody says he has

    const b = await chat(bob!); // bob last
    await expect.poll(() => b.saved.length).toBe(1);
    await expect.poll(a.has).toEqual(['> CD has [file: plan.png]', '> EF has [file: plan.png]', '> BB has [file: plan.png]']);
    // each said once: nothing more comes
    await settled(b);
    await settled(a);
    expect(a.has()).toHaveLength(3);
  });

  it('sent to several with send-file, then away: the next chat says who has it, one line each', async () => {
    const [alice, bob, carol] = await people('BB', 'CD');
    // `cli send-file`: a client that sends and goes, listening to nothing
    const sender = new TcClient(alice!.identity, server.url, alice!.book, alice!.sent);
    clients.push(sender);
    await sender.connect();
    await sendFile(sender, [id(bob!), id(carol!)], file('notes.txt'));
    await sender.close();
    await expect.poll(() => server.store.listConnections(id(alice!))).toEqual([]);

    const b = await chat(bob!);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.leave();
    const c = await chat(carol!);
    await expect.poll(() => c.saved.length).toBe(1);
    await c.leave();
    // read and downloaded, from each: four receipts waiting for alice, however long
    expect(receiptsWaitingFor(alice!)).toHaveLength(4);

    const a = await chat(alice!);
    await expect.poll(() => a.has().length).toBe(2);
    expect(a.has()).toEqual([
      expect.stringMatching(/^> BB has your file sent today at \d\d:\d\d$/),
      expect.stringMatching(/^> CD has your file sent today at \d\d:\d\d$/),
    ]);
    expect(a.reads()).toEqual([
      expect.stringMatching(/^> read by BB: your message sent today/),
      expect.stringMatching(/^> read by CD: your message sent today/),
    ]);
  });

  it('is said once, even if the chat is left and opened again', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('once.png'));
    await a.leave();
    const b = await chat(bob!);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.leave();
    const again = await chat(alice!);
    await expect.poll(() => again.has().length).toBe(1);
    await again.leave();
    const third = await chat(alice!);
    await settled(third);
    expect(third.lines).toEqual([]);
  });
});

describe('"> delete" and file receipts', () => {
  it('the receiver cannot take back having the file: "> delete" leaves the receipt for the sender', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('holiday.jpg'));
    await a.leave(); // alice is away

    const b = await chat(bob!);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.receipts.flush();
    expect(receiptsWaitingFor(alice!)).toHaveLength(2); // read, and downloaded
    b.client.unsend(id(alice!)); // bob types "> delete"
    for (const receipt of receiptsWaitingFor(alice!)) b.client.unsend(id(alice!), receipt.id); // and names each
    await settled(b);
    expect(receiptsWaitingFor(alice!)).toHaveLength(2);

    const back = await chat(alice!);
    await expect.poll(back.has).toEqual([expect.stringMatching(/^> BB has your file sent today at /)]);
  });

  it('"> delete" still takes back the receiver’s own messages, and leaves the file receipt', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('holiday.jpg'));
    await a.leave();

    const b = await chat(bob!);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.receipts.flush();
    await b.client.send(id(alice!), 'oops');
    b.client.unsend(id(alice!));
    await settled(b);

    const back = await chat(alice!);
    await expect.poll(() => back.has().length).toBe(1);
    expect(back.messages).toEqual([]); // "oops" was taken back
  });

  it('the sender’s "> delete" before it arrives: no file, so no receipt, and nothing printed', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('mistake.png'));
    a.client.unsend(id(bob!)); // "> delete": bob is offline, the message is taken back
    await settled(a);

    const b = await chat(bob!);
    await settled(b);
    expect(b.messages).toEqual([]);
    await b.leave();
    await settled(a);
    expect(a.lines).toEqual([]);
    expect(receiptsWaitingFor(alice!)).toEqual([]);
  });
});

describe('after a contact is removed', () => {
  it('no receipt goes either way, and nothing is printed', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('holiday.jpg'));
    await a.leave();
    const b = await chat(bob!);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.receipts.flush();
    expect(receiptsWaitingFor(alice!)).toHaveLength(2);

    // bob removes alice: what waited between them goes, the receipts with it (D21)
    await b.client.removeContact(id(alice!));
    expect(receiptsWaitingFor(alice!)).toEqual([]);

    // a file of hers he still had on screen is now "saved" again: nothing goes
    b.receipts.saved(b.messages[0]!);
    b.receipts.printed(b.messages[0]!);
    await b.receipts.flush();
    expect(receiptsWaitingFor(alice!)).toEqual([]);

    const back = await chat(alice!); // her list drops him on sync; nothing is said
    await back.client.syncContacts();
    await settled(back);
    expect(back.lines).toEqual([]);
    expect(b.lines).toEqual([]);
  });

  it('the sender removed the receiver after the download: the receipts said afterwards go nowhere, nothing printed', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const b = await chat(bob!, { auto: false });
    await sendFile(a.client, [id(bob!)], file('holiday.jpg'));
    await expect.poll(() => b.messages.length).toBe(1);
    await receiveFile(b.client, b.messages[0]!, join(dir, 'received', 'bob')); // downloaded and kept

    const dropped = new Promise<void>((resolve) => b.client.onContactRemoved(() => resolve()));
    await a.client.removeContact(id(bob!)); // alice ends it
    await dropped; // bob's device has dropped her, quietly

    b.receipts.printed(b.messages[0]!); // only now does bob's chat say it read it,
    b.receipts.saved(b.messages[0]!); // and that it has the file
    await b.receipts.flush();
    await settled(b);
    await settled(a);
    expect(receiptsWaitingFor(alice!)).toEqual([]);
    expect(a.lines).toEqual([]);
    expect(b.lines).toEqual([]);
  });
});

// Without --with-receipt — the default — nothing is said until the person types `> seen`,
// as on the phone nothing is said until a message is on screen (D26).
describe('cli chat without --with-receipt: receipts only at "> seen" (D26)', () => {
  const manual = { withReceipt: false };

  it('forgets to say it: the sender hears nothing — not while the chat is open, nor once it is closed', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const { messageId } = await a.client.send(id(bob!), 'hello');
    a.receipts.sent(messageId, { text: 'hello' });
    await sendFile(a.client, [id(bob!)], file('photo.png'));

    const b = await chat(bob!, manual);
    await expect.poll(() => b.saved.length).toBe(1); // printed both, saved the file
    expect(b.messages).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 300)); // longer than any batch waits
    await settled(b);
    await settled(a);
    expect(a.lines).toEqual([]);
    expect(receiptsWaitingFor(alice!)).toEqual([]);

    await b.leave(); // and never typed "> seen"
    await settled(a);
    expect(a.lines).toEqual([]);
    await a.leave();
    const later = await chat(alice!);
    await settled(later);
    expect(later.lines).toEqual([]);
  });

  it('"> seen": the sender is told then — each message read, and the file had', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const { messageId } = await a.client.send(id(bob!), 'hello');
    a.receipts.sent(messageId, { text: 'hello' });
    const { attachment, messageIds } = await sendFile(a.client, [id(bob!)], file('photo.png'));
    for (const m of messageIds) a.receipts.sent(m, { file: attachment.name! });

    const b = await chat(bob!, manual);
    await expect.poll(() => b.saved.length).toBe(1);
    await settled(a);
    expect(a.lines).toEqual([]);

    expect(await b.receipts.seen()).toEqual({ messages: 2, files: 1, invitations: 0 });
    await expect.poll(() => a.lines.length).toBe(3);
    expect(a.lines).toEqual(['> read: "hello"', '> read: [file: photo.png]', '> BB has [file: photo.png]']);
  });

  it('goes over the websocket when typed, as receipts asked to last — and not before', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await a.client.send(id(bob!), 'hello');
    await a.leave(); // away, so what bob sends waits on the server where it can be seen
    const b = await chat(bob!, manual);
    await expect.poll(() => b.messages.length).toBe(1);
    await settled(b);
    expect(receiptsWaitingFor(alice!)).toEqual([]);
    await b.receipts.seen();
    expect(receiptsWaitingFor(alice!).map((m) => m.from)).toEqual([id(bob!)]);
  });

  it('says what was shown so far: a file saved after "> seen" is said at the next one', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const { attachment, messageIds } = await sendFile(a.client, [id(bob!)], file('late.png'));
    for (const m of messageIds) a.receipts.sent(m, { file: attachment.name! });

    const b = await chat(bob!, { ...manual, auto: false });
    await expect.poll(() => b.messages.length).toBe(1);
    b.receipts.printed(b.messages[0]!); // on screen; the download not finished
    expect(await b.receipts.seen()).toEqual({ messages: 1, files: 0, invitations: 0 });
    await expect.poll(() => a.lines).toEqual(['> read: [file: late.png]']);

    await receiveFile(b.client, b.messages[0]!, join(dir, 'received', 'bob'));
    b.receipts.saved(b.messages[0]!);
    await settled(a);
    expect(a.has()).toEqual([]); // saved, but not yet said
    expect(await b.receipts.seen()).toEqual({ messages: 0, files: 1, invitations: 0 });
    await expect.poll(a.has).toEqual(['> BB has [file: late.png]']);
  });

  it('"> seen" twice: the second has nothing new to say, and says nothing', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await a.client.send(id(bob!), 'once');
    const b = await chat(bob!, manual);
    await expect.poll(() => b.messages.length).toBe(1);
    expect(await b.receipts.seen()).toEqual({ messages: 1, files: 0, invitations: 0 });
    expect(await b.receipts.seen()).toEqual({ messages: 0, files: 0, invitations: 0 });
    await expect.poll(() => a.reads().length).toBe(1);
    await settled(b);
    await settled(a);
    expect(a.reads()).toHaveLength(1);
  });

  it('says only what came before it: a message printed after "> seen" waits for the next', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    const first = await a.client.send(id(bob!), 'first');
    a.receipts.sent(first.messageId, { text: 'first' });
    const b = await chat(bob!, manual);
    await expect.poll(() => b.messages.length).toBe(1);
    await b.receipts.seen();
    const second = await a.client.send(id(bob!), 'second');
    a.receipts.sent(second.messageId, { text: 'second' });
    await expect.poll(() => b.messages.length).toBe(2);
    await settled(b);
    await settled(a);
    expect(a.reads()).toEqual(['> read: "first"']);
    await b.receipts.seen();
    await expect.poll(a.reads).toEqual(['> read: "first"', '> read: "second"']);
  });

  it('tells each sender of their own messages, and only them', async () => {
    const [alice, bob, carol] = await people('BB', 'CD');
    const b = await chat(bob!);
    const c = await chat(carol!);
    await b.client.send(id(alice!), 'from bob');
    await c.client.send(id(alice!), 'from carol');
    const a = await chat(alice!, manual);
    await expect.poll(() => a.messages.length).toBe(2);
    expect(await a.receipts.seen()).toEqual({ messages: 2, files: 0, invitations: 0 });
    await expect.poll(b.reads).toEqual([expect.stringMatching(/^> read by AZ: your message sent today/)]);
    await expect.poll(c.reads).toEqual([expect.stringMatching(/^> read by AZ: your message sent today/)]);
  });

  it('reaches a sender who is away, the next time they chat', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await a.client.send(id(bob!), 'are you there?');
    await a.leave();
    const b = await chat(bob!, manual);
    await expect.poll(() => b.messages.length).toBe(1);
    await b.receipts.seen();
    await b.leave();
    const back = await chat(alice!);
    await expect.poll(back.reads).toEqual([expect.stringMatching(/^> read by BB: your message sent today/)]);
  });

  it('"> seen", then "> delete": what was said stays said', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('photo.png'));
    await a.leave();
    const b = await chat(bob!, manual);
    await expect.poll(() => b.saved.length).toBe(1);
    await b.receipts.seen();
    expect(receiptsWaitingFor(alice!)).toHaveLength(2);
    b.client.unsend(id(alice!));
    await settled(b);
    expect(receiptsWaitingFor(alice!)).toHaveLength(2);
    const back = await chat(alice!);
    await expect.poll(() => back.lines.length).toBe(2);
  });

  it('"> delete" is not "> seen": deleting says nothing of what was read', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await a.client.send(id(bob!), 'hello');
    const b = await chat(bob!, manual);
    await expect.poll(() => b.messages.length).toBe(1);
    b.client.unsend(id(alice!));
    await settled(b);
    await settled(a);
    expect(a.lines).toEqual([]);
    expect(receiptsWaitingFor(alice!)).toEqual([]);
  });

  it('after the contact is removed, "> seen" sends nothing, and nothing is printed', async () => {
    const [alice, bob] = await people('BB');
    const a = await chat(alice!);
    await sendFile(a.client, [id(bob!)], file('photo.png'));
    const b = await chat(bob!, manual);
    await expect.poll(() => b.saved.length).toBe(1);
    const dropped = new Promise<void>((resolve) => b.client.onContactRemoved(() => resolve()));
    await a.client.removeContact(id(bob!));
    await dropped;
    expect(await b.receipts.seen()).toEqual({ messages: 0, files: 0, invitations: 0 });
    await settled(b);
    await settled(a);
    expect(receiptsWaitingFor(alice!)).toEqual([]);
    expect(a.lines).toEqual([]);
    expect(b.lines).toEqual([]);
  });
});

describe('group invitations in a chat (D28)', () => {
  it('`> seen` tells the creator, once; --with-receipt does it as they are printed', async () => {
    const [alice, bob, carol] = await people('BB', 'CD');
    const mk = (person: Person) => {
      const client = new TcClient(person.identity, server.url, person.book, person.sent);
      clients.push(client);
      return client;
    };
    server.store.addContact(bob.identity.deviceId, carol.identity.deviceId);
    await bob.book.put({ deviceId: carol.identity.deviceId, initials: 'CD', label: 'CD' });
    await carol.book.put({ deviceId: bob.identity.deviceId, initials: 'BB', label: 'BB' });

    const creator = mk(alice);
    const told: string[] = [];
    creator.onGroupStatus((_status, from, what) => told.push(`${from.name} ${what}`));
    await creator.connect();

    // Bob says it at `> seen`; Carol by itself.
    const wire = async (person: Person, automatic: boolean) => {
      const client = mk(person);
      const receipts = new ChatReceipts(client, () => {}, { automatic });
      client.onGroupInvite((invitation) =>
        receipts.invitationPrinted({ from: invitation.creator.deviceId, id: invitation.messageId }),
      );
      await client.connect();
      return receipts;
    };
    const [bobReceipts, carolReceipts] = [await wire(bob, false), await wire(carol, true)];
    await creator.createGroup([bob.identity.deviceId, carol.identity.deviceId]);

    await expect.poll(() => told).toEqual(['CD seen']); // Carol's, by itself
    expect(await bobReceipts.seen()).toEqual({ messages: 0, files: 0, invitations: 1 });
    await expect.poll(() => told.sort()).toEqual(['BB seen', 'CD seen']);
    expect(await bobReceipts.seen()).toEqual({ messages: 0, files: 0, invitations: 0 }); // once
    await carolReceipts.flush();
    expect(told).toHaveLength(2);
  });
});
