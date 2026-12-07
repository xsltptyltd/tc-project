// Real clients and the local server, with the server on the DynamoDB store the Lambdas use
// — talking to the stand-in client instead of AWS. The contact features, end to end.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { DynamoStore } from '../../ws-backend/lambdas/src/adapters/dynamodb-store';
import { FakeDynamoDB } from '../../ws-backend/lambdas/test/fake-dynamodb';
import {
  memorySentBook,
  MemoryContactBook,
  NotAContact,
  ServerError,
  TcClient,
  type Contact,
  type IncomingMessage,
  type Proximity,
  type ReadReceipt,
  type SentBook,
} from '../src';

let server: LocalServer<DynamoStore>;
let table: FakeDynamoDB;
const clients: TcClient[] = [];
const books = new Map<string, MemoryContactBook>();
const bookOf = (id: Identity) => books.get(id.deviceId) ?? books.set(id.deviceId, new MemoryContactBook()).get(id.deviceId)!;
// What each device sent, kept across its clients (D26).
const sentBooks = new Map<string, SentBook>();
const sentOf = (id: Identity) => sentBooks.get(id.deviceId) ?? sentBooks.set(id.deviceId, memorySentBook()).get(id.deviceId)!;
const room = (value: string): Proximity => ({ announce: async () => ({ value, stop() {} }), sense: async () => value });

async function connect(identity = generateIdentity(), onMessage?: (client: TcClient, m: IncomingMessage) => void) {
  const client = new TcClient(identity, server.url, bookOf(identity), sentOf(identity));
  if (onMessage) client.onMessage((m) => onMessage(client, m));
  clients.push(client);
  await client.connect();
  return { client, identity };
}

async function meet(a: Awaited<ReturnType<typeof connect>>, b: Awaited<ReturnType<typeof connect>>) {
  const added = new Promise<Contact>((resolve) => a.client.onInvitee(resolve));
  const { invitation } = await a.client.invite('AZ', room('kitchen'));
  await b.client.accept(invitation, 'BB', room('kitchen'));
  await added;
}

beforeAll(() => init());
beforeEach(async () => {
  books.clear();
  sentBooks.clear();
  table = new FakeDynamoDB(2);
  server = await startLocalServer(0, '127.0.0.1', { store: new DynamoStore('table', table) });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

describe('contacts on DynamoDB, end to end', () => {
  it('refuses strangers, then lets two who met write both ways', async () => {
    const alice = await connect();
    const bob = await connect();
    books.get(alice.identity.deviceId)!.contacts.set(bob.identity.deviceId, { deviceId: bob.identity.deviceId, initials: 'BB', label: 'BB' });
    await expect(alice.client.send(bob.identity.deviceId, 'hi')).rejects.toEqual(new ServerError('not_a_contact'));

    await meet(alice, bob);
    const toBob = new Promise<string>((resolve) => bob.client.onMessage((m) => resolve(m.text)));
    await alice.client.send(bob.identity.deviceId, 'hello');
    expect(await toBob).toBe('hello');
  });

  it('refuses a code from another room without using it up', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    const { invitation } = await alice.client.invite('AZ', room('kitchen'));
    await expect(carol.client.accept(invitation, 'CC', room('garden'))).rejects.toEqual(new ServerError('invitation_invalid'));
    await expect(bob.client.accept(invitation, 'BB', room('kitchen'))).resolves.toMatchObject({ label: 'AZ' });
  });

  it('removes a contact from both lists at once, and from an offline list on its next sync', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    await meet(alice, bob);
    await meet(alice, carol);
    await carol.client.close();

    const bobDropped = new Promise<string>((resolve) => bob.client.onContactRemoved(resolve));
    await alice.client.removeContact(bob.identity.deviceId);
    await alice.client.removeContact(carol.identity.deviceId);
    expect(await bobDropped).toBe(alice.identity.deviceId);
    expect(bookOf(alice.identity).contacts.size).toBe(0);
    expect(bookOf(carol.identity).contacts.size).toBe(1); // offline: not yet

    const carolAgain = await connect(carol.identity);
    await carolAgain.client.syncContacts();
    expect(bookOf(carol.identity).contacts.size).toBe(0);
    await expect(bob.client.send(alice.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    expect([...table.items.keys()].filter((k) => k.includes('|CONTACT#'))).toEqual([]);
  });

  it('deletes what was waiting between them when a contact ends', async () => {
    const alice = await connect();
    const bob = await connect();
    await meet(alice, bob);
    await bob.client.close();
    await alice.client.send(bob.identity.deviceId, 'one');
    await alice.client.send(bob.identity.deviceId, 'two');
    expect([...table.items.keys()].filter((k) => k.includes('|MSG#'))).toHaveLength(2);
    await alice.client.removeContact(bob.identity.deviceId);
    expect([...table.items.keys()].filter((k) => k.includes('|MSG#'))).toEqual([]);
  });
});

describe('read receipts and "> delete" on DynamoDB, end to end (D26)', () => {
  /** The receipts waiting for `to` in the table: lasting — no expiry — and not delivered. */
  const waitingReceipts = (to: string) =>
    [...table.items.values()].filter(
      (item) =>
        item.PK === `DEVICE#${to}` &&
        String(item.SK).startsWith('MSG#') &&
        !('expiresAt' in item) &&
        !('ttl' in item) &&
        item.delivered !== true,
    );
  const messagesFor = (to: string) =>
    [...table.items.values()].filter((item) => item.PK === `DEVICE#${to}` && String(item.SK).startsWith('MSG#'));

  /** Alice and bob meet; alice writes `texts` and goes — until the server no longer has her. */
  async function aliceWritesAndGoes(...texts: string[]) {
    const alice = await connect();
    const bob = await connect();
    await meet(alice, bob);
    await bob.client.close();
    const sent: string[] = [];
    for (const text of texts) sent.push((await alice.client.send(bob.identity.deviceId, text)).messageId);
    await alice.client.close();
    await expect.poll(() => server.store.listConnections(alice.identity.deviceId)).toEqual([]);
    return { alice: alice.identity, bob: bob.identity, sent };
  }
  async function aliceBack(alice: Identity) {
    const client = new TcClient(alice, server.url, bookOf(alice), sentOf(alice));
    clients.push(client);
    const reads: ReadReceipt[] = [];
    const messages: string[] = [];
    client.onRead((r) => reads.push(r));
    client.onMessage((m) => messages.push(m.text));
    await client.connect();
    await client.syncContacts();
    return { messages, ids: () => reads.flatMap((r) => r.messages.map((m) => m.id)) };
  }
  const readsAll = (client: TcClient, m: IncomingMessage) => void client.markRead(m.from, [m.id]);

  it('the scenario: B read A’s message, A is offline, B types "> delete" — A still learns it', async () => {
    const { alice, bob, sent } = await aliceWritesAndGoes('dinner on friday?');
    const { client } = await connect(bob, readsAll);
    await expect.poll(() => waitingReceipts(alice.deviceId)).toHaveLength(1);
    client.unsend(alice.deviceId);
    await client.syncContacts();
    expect(waitingReceipts(alice.deviceId)).toHaveLength(1);
    const back = await aliceBack(alice);
    await expect.poll(back.ids).toEqual(sent);
    await expect.poll(() => messagesFor(alice.deviceId)).toEqual([]); // collected: gone
  });

  it('B cannot take it back by naming it either', async () => {
    const { alice, bob, sent } = await aliceWritesAndGoes('dinner on friday?');
    const { client } = await connect(bob, readsAll);
    await expect.poll(() => waitingReceipts(alice.deviceId)).toHaveLength(1);
    const receiptId = waitingReceipts(alice.deviceId)[0]!.id as string;
    client.unsend(alice.deviceId, receiptId);
    await client.syncContacts();
    expect(waitingReceipts(alice.deviceId).map((item) => item.id)).toEqual([receiptId]);
    const back = await aliceBack(alice);
    await expect.poll(back.ids).toEqual(sent);
  });

  it('takes back B’s waiting messages in the same "> delete", and only those', async () => {
    const { alice, bob, sent } = await aliceWritesAndGoes('one', 'two');
    const { client } = await connect(bob, readsAll);
    await expect.poll(() => waitingReceipts(alice.deviceId).length).toBeGreaterThan(0);
    await client.send(alice.deviceId, 'oops');
    client.unsend(alice.deviceId);
    await client.syncContacts();
    expect(messagesFor(alice.deviceId).every((item) => !('expiresAt' in item))).toBe(true);
    const back = await aliceBack(alice);
    // One receipt per message here, sent within the same second: DynamoDB lists those in
    // either order (D16), so which comes first is not the point.
    await expect.poll(() => back.ids().sort()).toEqual([...sent].sort());
    expect(back.messages).toEqual([]);
  });
});
