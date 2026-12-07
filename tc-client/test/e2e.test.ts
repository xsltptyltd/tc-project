// Two clients talking through the local server: the whole path, on one machine.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  decryptFrom,
  encryptFor,
  generateIdentity,
  init,
  invitationKey,
  invitationMac,
  invitationTokenId,
  newInvitationSecret,
  type Identity,
} from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  ContactList,
  MemoryContactBook,
  NotAContact,
  ProximityUnavailable,
  REQUEST_TIMEOUT_MS,
  ServerError,
  TcClient,
  textInvitationCodec,
  type IncomingMessage,
  type Contact,
  type Proximity,
  type ReadReceipt,
  type DownloadReceipt,
  memorySentBook,
  type SentBook,
} from '../src';
import { READ_MAX_IDS, type DeviceId, type Envelope, type ReadPayload } from 'tc-protocol';

let server: LocalServer;
const clients: TcClient[] = [];

// Each identity's own contact book, as its device would keep it across connections.
const books = new Map<string, MemoryContactBook>();
const bookOf = (identity: Identity) =>
  books.get(identity.deviceId) ?? books.set(identity.deviceId, new MemoryContactBook()).get(identity.deviceId)!;

// And what each sent, and to whom, kept across its clients as a device keeps it (D26).
const sentBooks = new Map<string, SentBook>();
const sentBookOf = (identity: Identity) =>
  sentBooks.get(identity.deviceId) ?? sentBooks.set(identity.deviceId, memorySentBook()).get(identity.deviceId)!;

/** A client for `identity`, with that identity's contact book and record of what it sent. */
function clientFor(identity: Identity, url = server.url): TcClient {
  return new TcClient(identity, url, bookOf(identity), sentBookOf(identity));
}

async function connect(identity = generateIdentity()) {
  const client = clientFor(identity);
  clients.push(client);
  await client.connect();
  return { client, identity };
}

/**
 * Makes two devices contacts, as an accepted invitation would: on the server (D19), and
 * in each one's own contact book (D20). The invitation tests do it for real.
 */
function befriend(a: Identity, b: Identity) {
  server.store.addContact(a.deviceId, b.deviceId);
  void bookOf(a).put({ deviceId: b.deviceId, initials: 'XX', label: 'XX' });
  void bookOf(b).put({ deviceId: a.deviceId, initials: 'XX', label: 'XX' });
}

/** Two devices side by side, as far as the test is concerned: they share `value`. */
function sideBySide(value: string): Proximity {
  return { announce: async () => ({ value, stop() {} }), sense: async () => value };
}
const together = sideBySide('room 1');

/** Only in the two devices' own books, as when there is no real server to tell. */
function befriendLocally(a: Identity, b: Identity) {
  void bookOf(a).put({ deviceId: b.deviceId, initials: 'XX', label: 'XX' });
  void bookOf(b).put({ deviceId: a.deviceId, initials: 'XX', label: 'XX' });
}

const nextMessage = (client: TcClient) =>
  new Promise<IncomingMessage>((resolve) => client.onMessage(resolve));

beforeAll(() => init());
beforeEach(async () => {
  books.clear();
  sentBooks.clear();
  server = await startLocalServer();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

describe('end to end', () => {
  it('delivers a message only the receiver can read', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const received = nextMessage(bob.client);

    const receipt = await alice.client.send(bob.identity.deviceId, 'see you at 8');

    expect(await received).toEqual({
      id: receipt.messageId,
      from: alice.identity.deviceId,
      name: 'XX',
      text: 'see you at 8',
    });

    // What the server holds is unreadable.
    const stored = server.store.messages.get(receipt.messageId);
    expect(stored?.from).toBe(alice.identity.deviceId);
    expect(JSON.stringify(stored)).not.toContain('see you');
  });

  it('keeps the message when the receiver is offline', async () => {
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);

    const receipt = await alice.client.send(bob.deviceId, 'are you there?');

    expect(receipt).toEqual({ messageId: receipt.messageId });
    expect(server.store.messages.has(receipt.messageId)).toBe(true);
  });

  it('delivers messages sent while the receiver was offline once it connects', async () => {
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);
    await alice.client.send(bob.deviceId, 'first');
    await alice.client.send(bob.deviceId, 'second');

    const bobClient = clientFor(bob);
    clients.push(bobClient);
    const received: string[] = [];
    bobClient.onMessage((m) => received.push(`${m.from === alice.identity.deviceId ? 'alice' : '?'}: ${m.text}`));
    await bobClient.connect();

    await expect.poll(() => received).toEqual(['alice: first', 'alice: second']);
  });

  it('delivers to a receiver that is already online straight away, once', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const received: string[] = [];
    bob.client.onMessage((m) => received.push(m.text));

    await alice.client.send(bob.identity.deviceId, 'now');
    await expect.poll(() => received).toEqual(['now']);
    // a later message is not preceded by a second copy of the first
    await alice.client.send(bob.identity.deviceId, 'and now');
    await expect.poll(() => received).toEqual(['now', 'and now']);
  });

  it('deletes a message from the server once the receiver has it', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const received = nextMessage(bob.client);

    const receipt = await alice.client.send(bob.identity.deviceId, 'read once');
    await received;

    await expect.poll(() => server.store.messages.has(receipt.messageId)).toBe(false);
  });

  it('does not deliver a message again to someone joining a second time', async () => {
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);
    await alice.client.send(bob.deviceId, 'only once');

    const first = clientFor(bob);
    clients.push(first);
    const firstTime: string[] = [];
    first.onMessage((m) => firstTime.push(m.text));
    await first.connect();
    await expect.poll(() => firstTime).toEqual(['only once']);
    await first.close();

    const second = clientFor(bob);
    clients.push(second);
    const secondTime: string[] = [];
    second.onMessage((m) => secondTime.push(m.text));
    await second.connect();
    // Something new, to know that the fetch has been answered by the time it arrives.
    await alice.client.send(bob.deviceId, 'new');
    await expect.poll(() => secondTime).toEqual(['new']);
    // The acknowledgement goes after the message is shown: wait for the server to have it.
    await expect.poll(() => server.store.messages.size).toBe(0);
  });

  it('deletes a message nobody received once its lifetime is over, in real time', async () => {
    await server.close();
    server = await startLocalServer(0, '127.0.0.1', { messageTtlSeconds: 1 });
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);

    await alice.client.send(bob.deviceId, 'too late');
    // Nobody asks for it: only the server's sweeper can remove it.
    await expect.poll(() => server.store.messages.size, { timeout: 3000 }).toBe(0);

    const late = clientFor(bob);
    clients.push(late);
    const received: string[] = [];
    late.onMessage((m) => received.push(m.text));
    await late.connect();
    await alice.client.send(bob.deviceId, 'in time'); // live, and marks the fetch as answered
    await expect.poll(() => received).toEqual(['in time']);
  });

  it('lets the sender take back what the receiver has not received', async () => {
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);
    await alice.client.send(bob.deviceId, 'forget this');
    await alice.client.send(bob.deviceId, 'and this');

    alice.client.unsend(bob.deviceId);
    await expect.poll(() => server.store.messages.size).toBe(0);

    const late = clientFor(bob);
    clients.push(late);
    const received: string[] = [];
    late.onMessage((m) => received.push(m.text));
    await late.connect();
    await alice.client.send(bob.deviceId, 'hello'); // live, and marks the fetch as answered
    await expect.poll(() => received).toEqual(['hello']);
  });

  it('carries a conversation both ways', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);

    const toBob = nextMessage(bob.client);
    await alice.client.send(bob.identity.deviceId, 'ping');
    expect((await toBob).text).toBe('ping');

    const toAlice = nextMessage(alice.client);
    await bob.client.send(alice.identity.deviceId, 'pong');
    expect((await toAlice).text).toBe('pong');
  });

  it('reports a refused connection as a failed connect', async () => {
    const stranger = new TcClient(generateIdentity(), server.url);
    // sign with one identity while claiming another: the server must refuse
    const impostor = new TcClient(
      { ...generateIdentity(), deviceId: generateIdentity().deviceId },
      server.url,
    );
    await expect(impostor.connect()).rejects.toThrow('could not connect');
    await stranger.connect();
    await stranger.close();
  });

  it('tells the app when the connection ends', async () => {
    const alice = await connect();
    const closed = new Promise<void>((resolve) => alice.client.onClose(resolve));
    await server.close();
    await closed;
    expect(alice.client.connected).toBe(false);
    server = await startLocalServer();
  });

  it('refuses a connection without a valid proof', async () => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = new WebSocket(`${server.url}/?auth=nonsense`);
      socket.on('open', () => resolve('open'));
      socket.on('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
      socket.on('error', () => resolve('error'));
    });
    expect(outcome).toBe('http 401');
  });

  it('forgets a device when it disconnects', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    await bob.client.close();
    // the server processes the close asynchronously
    await expect
      .poll(async () => (await server.store.listConnections(bob.identity.deviceId)).length)
      .toBe(0);

    // sending still succeeds, and the sender cannot tell the difference
    const receipt = await alice.client.send(bob.identity.deviceId, 'gone?');
    expect(Object.keys(receipt)).toEqual(['messageId']);
  });
});

describe('contacts and invitations, end to end', () => {
  const notAContact = new ServerError('not_a_contact');

  it('does not let two devices that never met write to each other', async () => {
    const alice = await connect();
    const charlie = await connect();
    const received: string[] = [];
    charlie.client.onMessage((m) => received.push(m.text));

    // Refused on each device before anything is encrypted (D20)…
    await expect(alice.client.send(charlie.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    await expect(charlie.client.send(alice.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    expect(server.store.messages.size).toBe(0);
    expect(received).toEqual([]);
  });

  it('is refused by the backend too, even for a device whose own book says otherwise', async () => {
    const alice = await connect();
    const charlie = await connect();
    befriendLocally(alice.identity, charlie.identity); // but never met: not on the server
    await expect(alice.client.send(charlie.identity.deviceId, 'hi')).rejects.toEqual(notAContact);
    expect(server.store.messages.size).toBe(0);
  });

  it('lets two people side by side exchange keys and initials with a code, checked by the MAC', async () => {
    const alice = await connect();
    const bob = await connect();
    const invitee = new Promise<Contact>((resolve) => alice.client.onInvitee(resolve));

    const open = await alice.client.invite('AZ', together);
    expect(open.expiresIn).toBe(20);
    // What alice shows, and what bob reads: here text, on a phone a QR code.
    const read = textInvitationCodec.decode(textInvitationCodec.encode(open.invitation))!;
    const inviter = await bob.client.accept(read, 'BB', together);

    expect(inviter).toEqual({ deviceId: alice.identity.deviceId, initials: 'AZ', label: 'AZ' });
    expect(await invitee).toEqual({ deviceId: bob.identity.deviceId, initials: 'BB', label: 'BB' });
    // Each now trusts exactly the other's key: bob's from the code, alice's from the MAC.
    expect([...bookOf(alice.identity).contacts.values()]).toEqual([await invitee]);
    expect([...bookOf(bob.identity).contacts.values()]).toEqual([inviter]);
    // The backend never had the secret.
    expect(JSON.stringify([...server.store.invitations.values()])).not.toContain(open.invitation.secret);
  });

  it('makes the two contacts, who can then write to each other both ways — and only them', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    const { invitation } = await alice.client.invite('AZ', together);
    await bob.client.accept(invitation, 'BB', together);

    const toAlice = nextMessage(alice.client);
    await bob.client.send(alice.identity.deviceId, 'hi AZ');
    expect(await toAlice).toMatchObject({ from: bob.identity.deviceId, name: 'BB', text: 'hi AZ' });
    const toBob = nextMessage(bob.client);
    await alice.client.send(bob.identity.deviceId, 'hi BB');
    expect((await toBob).text).toBe('hi BB');

    await expect(carol.client.send(alice.identity.deviceId, 'me too?')).rejects.toThrow(NotAContact);
  });

  it('refuses a code accepted from another room, without using it up', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    const { invitation } = await alice.client.invite('AZ', sideBySide('room 1'));

    await expect(carol.client.accept(invitation, 'CC', sideBySide('room 2'))).rejects.toEqual(
      new ServerError('invitation_invalid'),
    );
    await expect(carol.client.send(alice.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    // The real invitee, in the room, still can.
    await expect(bob.client.accept(invitation, 'BB', sideBySide('room 1'))).resolves.toMatchObject({
      initials: 'AZ',
    });
  });

  it('shows no invitation, and registers nothing, when the inviter cannot announce proximity', async () => {
    const alice = await connect();
    const nowhere: Proximity = {
      announce: () => Promise.reject(new ProximityUnavailable('Bluetooth is off')),
      sense: () => Promise.reject(new ProximityUnavailable('Bluetooth is off')),
    };
    await expect(alice.client.invite('AZ', nowhere)).rejects.toThrow(ProximityUnavailable);
    expect(server.store.invitations.size).toBe(0);
  });

  it('fails an acceptance without proximity before it reaches the backend, so it can be retried', async () => {
    const alice = await connect();
    const bob = await connect();
    const { invitation } = await alice.client.invite('AZ', together);
    const notYet: Proximity = { ...together, sense: () => Promise.reject(new ProximityUnavailable('no room')) };

    await expect(bob.client.accept(invitation, 'BB', notYet)).rejects.toThrow(ProximityUnavailable);
    expect([...server.store.invitations.values()][0]?.acceptedBy).toBeUndefined();
    await expect(bob.client.accept(invitation, 'BB', together)).resolves.toBeDefined();
  });

  it('stops announcing once the invitation is accepted, or closed', async () => {
    const alice = await connect();
    const bob = await connect();
    const stopped: string[] = [];
    const tracked = (value: string): Proximity => ({
      announce: async () => ({ value, stop: () => stopped.push(value) }),
      sense: async () => value,
    });
    const accepted = new Promise<Contact>((resolve) => alice.client.onInvitee(resolve));

    const first = await alice.client.invite('AZ', tracked('first'));
    await bob.client.accept(first.invitation, 'BB', tracked('first'));
    await accepted;
    expect(stopped).toEqual(['first']);

    const second = await alice.client.invite('AZ', tracked('second'));
    second.close();
    expect(stopped).toEqual(['first', 'second']);
  });

  it('keeps a corrupted server out of the middle: a swapped key is caught, never trusted, never used', async () => {
    // The server as alice sees it: everything relayed, except that whoever accepts her
    // invitation is replaced by mallory — the server's own key — and mallory then writes
    // to her as the new contact.
    const mallory = generateIdentity();
    const aliceIdentity = generateIdentity();
    const aliceId = aliceIdentity.deviceId;
    const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => relay.once('listening', resolve));
    relay.on('connection', (down, request) => {
      const up = new WebSocket(server.url + request.url);
      const early: string[] = [];
      up.on('open', () => early.splice(0).forEach((frame) => up.send(frame)));
      down.on('message', (data) => (up.readyState === up.OPEN ? up.send(data.toString()) : early.push(data.toString())));
      down.on('close', () => up.close());
      up.on('message', (data) => {
        const event = JSON.parse(data.toString());
        if (event.type !== 'invitee') return down.send(data.toString());
        down.send(JSON.stringify({ ...event, invitee: mallory.deviceId }));
        const ciphertext = encryptFor(mallory, aliceId, { v: 1, text: 'it is me, bob' });
        down.send(JSON.stringify({
          type: 'message',
          envelope: { id: 'x1', from: mallory.deviceId, to: aliceId, ciphertext, sentAt: 0, expiresAt: 9e9 },
        }));
      });
    });
    try {
      const alice = clientFor(aliceIdentity, `ws://127.0.0.1:${(relay.address() as { port: number }).port}`);
      clients.push(alice);
      const shown: string[] = [];
      const verified: Contact[] = [];
      const forged = new Promise<void>((resolve) => alice.onForgedInvitee(resolve));
      alice.onMessage((m) => shown.push(m.text));
      alice.onInvitee((invitee) => verified.push(invitee));
      await alice.connect();
      const bob = await connect();

      const { invitation } = await alice.invite('AZ', together);
      await bob.client.accept(invitation, 'BB', together);
      await forged; // alice is told

      expect(verified).toEqual([]);
      expect(bookOf(aliceIdentity).contacts.size).toBe(0);
      // Nothing is ever encrypted to the server's key, and nothing from it is shown.
      await expect(alice.send(mallory.deviceId, 'secret plans')).rejects.toThrow(NotAContact);
      await alice.send(aliceId, 'flush').catch(() => {}); // one more round trip
      expect(shown).toEqual([]);
    } finally {
      for (const socket of relay.clients) socket.terminate();
      await new Promise((resolve) => relay.close(resolve));
    }
  });

  it('numbers people with the same initials in each list, and shows a message under its alias', async () => {
    const alice = await connect();
    const [bob, betty] = [await connect(), await connect()];
    const meet = async (invitee: typeof bob, initials: string) => {
      const added = new Promise<Contact>((resolve) => alice.client.onInvitee(resolve));
      const { invitation } = await alice.client.invite('AB', together);
      const inviter = await invitee.client.accept(invitation, initials, together);
      return { forAlice: await added, forThem: inviter };
    };
    const first = await meet(bob, 'BB');
    const second = await meet(betty, 'BB');
    expect([first.forAlice.label, second.forAlice.label]).toEqual(['BB', 'BB2']);
    expect([first.forThem.label, second.forThem.label]).toEqual(['AB', 'AB']); // their own lists

    await new ContactList(bookOf(alice.identity)).setAlias(betty.identity.deviceId, 'Betty');
    const received = nextMessage(alice.client);
    await betty.client.send(alice.identity.deviceId, 'hi');
    expect(await received).toMatchObject({ name: 'Betty', text: 'hi' });
  });

  it('lets an invitation be accepted once', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    const { invitation } = await alice.client.invite('AZ', together);
    await bob.client.accept(invitation, 'BB', together);
    await expect(carol.client.accept(invitation, 'CC', together)).rejects.toEqual(
      new ServerError('invitation_invalid'),
    );
  });

  it('stops working when its lifetime, set on the server, is over', async () => {
    await server.close();
    server = await startLocalServer(0, '127.0.0.1', { invitationTtlSeconds: 1 });
    const alice = await connect();
    const bob = await connect();
    const open = await alice.client.invite('AZ', together);
    expect(open.expiresIn).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await expect(bob.client.accept(open.invitation, 'BB', together)).rejects.toThrow('invitation_invalid');
    // Refused on read at once; deleted by the sweeper on its next round.
    await expect.poll(() => server.store.invitations.size, { timeout: 3000 }).toBe(0);
  });

  it('does not let a device accept its own invitation', async () => {
    const alice = await connect();
    const { invitation } = await alice.client.invite('AZ', together);
    await expect(alice.client.accept(invitation, 'AZ', together)).rejects.toThrow('your own invitation');
  });

  it('refuses initials the backend would refuse, before sending anything', async () => {
    const alice = await connect();
    await expect(alice.client.invite('az', together)).rejects.toThrow();
    await expect(alice.client.invite('ABCDE', together)).rejects.toThrow();
    expect(server.store.invitations.size).toBe(0);
  });
});

describe('removing a contact, end to end', () => {
  /** alice and bob, connected, contacts for real: met through an invitation. */
  async function aliceAndBob() {
    const alice = await connect();
    const bob = await connect();
    const added = new Promise<Contact>((resolve) => alice.client.onInvitee(resolve));
    const { invitation } = await alice.client.invite('AZ', together);
    await bob.client.accept(invitation, 'BB', together);
    await added;
    return { alice, bob };
  }

  it('drops it from both lists at once when both are connected, and neither can write', async () => {
    const { alice, bob } = await aliceAndBob();
    const droppedByBob = new Promise<string>((resolve) => bob.client.onContactRemoved(resolve));

    await alice.client.removeContact(bob.identity.deviceId);

    expect(await droppedByBob).toBe(alice.identity.deviceId);
    expect(bookOf(alice.identity).contacts.size).toBe(0);
    expect(bookOf(bob.identity).contacts.size).toBe(0);
    await expect(alice.client.send(bob.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    await expect(bob.client.send(alice.identity.deviceId, 'hi')).rejects.toThrow(NotAContact);
    expect(await server.store.isContact(alice.identity.deviceId, bob.identity.deviceId)).toBe(false);
  });

  it('drops it from the other list when that device next connects, if it was offline', async () => {
    const { alice, bob } = await aliceAndBob();
    await bob.client.close();
    await alice.client.removeContact(bob.identity.deviceId);
    expect(bookOf(bob.identity).contacts.size).toBe(1); // bob's device has not heard yet

    const later = clientFor(bob.identity);
    clients.push(later);
    await later.connect();
    await later.syncContacts();
    expect(bookOf(bob.identity).contacts.size).toBe(0);
  });

  it('follows a removal of one contact among several, but not a list that lost them all', async () => {
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    befriend(alice.identity, bob.identity);
    befriend(alice.identity, carol.identity);

    // Bob removed alice while she was not looking: one of two, followed.
    await server.store.removeContact(alice.identity.deviceId, bob.identity.deviceId);
    expect(await alice.client.syncContacts()).toBe('synced');
    expect([...bookOf(alice.identity).contacts.keys()]).toEqual([carol.identity.deviceId]);

    // The server has lost everything (a restart, another table): all of several, refused.
    befriend(alice.identity, bob.identity);
    server.store.contacts.clear();
    expect(await alice.client.syncContacts()).toBe('refused');
    expect(bookOf(alice.identity).contacts.size).toBe(2);
  });

  it('leaves nobody with half a contact when the inviter never saw the acceptance', async () => {
    const alice = await connect();
    const bob = await connect();
    const dropped: string[] = [];
    bob.client.onContactRemoved((id) => dropped.push(id));
    const { invitation } = await alice.client.invite('AZ', together);
    await alice.client.close(); // her connection drops while the code is showing
    await bob.client.accept(invitation, 'BB', together);
    await bob.client.send(alice.identity.deviceId, 'hello?'); // nobody will ever show this
    expect(bookOf(alice.identity).contacts.size).toBe(0);
    expect(await server.store.isContact(alice.identity.deviceId, bob.identity.deviceId)).toBe(true);

    // Alice's device, back, finds a contact it never checked, and ends it for both.
    const later = clientFor(alice.identity);
    clients.push(later);
    await later.connect();
    expect(await later.syncContacts()).toBe('synced');
    expect(await server.store.isContact(alice.identity.deviceId, bob.identity.deviceId)).toBe(false);
    expect(server.store.messages.size).toBe(0);
    await expect.poll(() => bookOf(bob.identity).contacts.size).toBe(0);
    expect(dropped).toEqual([alice.identity.deviceId]);
  });

  it('deletes what was waiting between them, so it never arrives', async () => {
    const { alice, bob } = await aliceAndBob();
    await bob.client.close();
    await alice.client.send(bob.identity.deviceId, 'for later');
    expect(server.store.messages.size).toBe(1);
    await alice.client.removeContact(bob.identity.deviceId);
    expect(server.store.messages.size).toBe(0);
  });

  it('keeps nothing: meeting again gives a fresh label and no alias', async () => {
    const { alice, bob } = await aliceAndBob();
    await new ContactList(bookOf(alice.identity)).setAlias(bob.identity.deviceId, 'Bobby');
    await alice.client.removeContact(bob.identity.deviceId);

    const added = new Promise<Contact>((resolve) => alice.client.onInvitee(resolve));
    const { invitation } = await alice.client.invite('AZ', together);
    await bob.client.accept(invitation, 'BB', together);
    expect(await added).toEqual({ deviceId: bob.identity.deviceId, initials: 'BB', label: 'BB' });
    const received = nextMessage(alice.client);
    await bob.client.send(alice.identity.deviceId, 'back');
    expect(await received).toMatchObject({ name: 'BB', text: 'back' });
  });

  it('leaves every other contact as it was', async () => {
    const { alice, bob } = await aliceAndBob();
    const carol = await connect();
    const { invitation } = await alice.client.invite('AZ', together);
    await carol.client.accept(invitation, 'CC', together);
    await expect.poll(() => bookOf(alice.identity).contacts.size).toBe(2);

    await alice.client.removeContact(bob.identity.deviceId);
    await alice.client.syncContacts();
    expect([...bookOf(alice.identity).contacts.keys()]).toEqual([carol.identity.deviceId]);
    expect([...bookOf(carol.identity).contacts.keys()]).toEqual([alice.identity.deviceId]);
  });
});

describe('read receipts, end to end (D26)', () => {
  /** Every envelope the backend is given to keep, as it is given it. */
  function recordStored(): Envelope[] {
    const stored: Envelope[] = [];
    const put = server.store.putMessage.bind(server.store);
    server.store.putMessage = async (envelope) => {
      stored.push(structuredClone(envelope));
      await put(envelope);
    };
    return stored;
  }
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const idsOf = (receipts: ReadReceipt[]) => receipts.flatMap((r) => r.messages.map((m) => m.id));

  it('tells the sender its message was read, in a message only the sender can read', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const stored = recordStored();
    const reads: ReadReceipt[] = [];
    const toAlice: IncomingMessage[] = [];
    alice.client.onRead((r) => reads.push(r));
    alice.client.onMessage((m) => toAlice.push(m));
    // Bob has seen it as soon as he has it, as in the terminal.
    bob.client.onMessage((m) => void bob.client.markRead(m.from, [m.id]));

    const before = nowSeconds();
    const { messageId } = await alice.client.send(bob.identity.deviceId, 'see you at 8');

    await expect.poll(() => reads.length).toBe(1);
    expect(reads[0]).toMatchObject({ from: bob.identity.deviceId, name: 'XX', messages: [{ id: messageId }] });
    expect(reads[0]!.messages[0]!.sentAt).toBeGreaterThanOrEqual(before);
    expect(reads[0]!.messages[0]!.sentAt).toBeLessThanOrEqual(nowSeconds());
    expect(toAlice).toEqual([]); // a receipt is not a message
    // Both acknowledged, so both gone from the backend.
    await expect.poll(() => server.store.messages.size).toBe(0);

    // To the backend, the receipt is a message from Bob to Alice asked to last: no
    // expiry. Nothing in it is readable, not even the id of the message it is about.
    expect(stored).toHaveLength(2);
    const [message, receipt] = stored;
    expect(message!.expiresAt).toBeDefined();
    expect(receipt!.expiresAt).toBeUndefined();
    expect(Object.keys(receipt!).sort()).toEqual(Object.keys(message!).filter((k) => k !== 'expiresAt').sort());
    expect(receipt).toMatchObject({ from: bob.identity.deviceId, to: alice.identity.deviceId });
    expect(JSON.stringify(receipt)).not.toContain(messageId);
    expect(JSON.stringify(receipt)).not.toContain('read');
  });

  it('reports only what was seen: a message not marked read stays unreported', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const reads: ReadReceipt[] = [];
    alice.client.onRead((r) => reads.push(r));
    const received: IncomingMessage[] = [];
    bob.client.onMessage((m) => received.push(m));

    const first = await alice.client.send(bob.identity.deviceId, 'one');
    const second = await alice.client.send(bob.identity.deviceId, 'two');
    const third = await alice.client.send(bob.identity.deviceId, 'three');
    await expect.poll(() => received.length).toBe(3);
    // Received, and acknowledged — but on the phone, only two were on screen.
    await bob.client.markRead(alice.identity.deviceId, [third.messageId, first.messageId]);

    await expect.poll(() => idsOf(reads)).toEqual([third.messageId, first.messageId]);
    await bob.client.markRead(alice.identity.deviceId, [second.messageId]);
    await expect.poll(() => idsOf(reads)).toEqual([third.messageId, first.messageId, second.messageId]);
  });

  it('goes both ways, and a receipt is never answered with one: no loop between two devices', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const stored = recordStored();
    const reads = { alice: [] as ReadReceipt[], bob: [] as ReadReceipt[] };
    for (const [name, side] of [['alice', alice], ['bob', bob]] as const) {
      side.client.onMessage((m) => void side.client.markRead(m.from, [m.id]));
      side.client.onRead((r) => reads[name].push(r));
    }

    const fromAlice = await alice.client.send(bob.identity.deviceId, 'hi bob');
    const fromBob = await bob.client.send(alice.identity.deviceId, 'hi alice');

    const both = () => ({ alice: idsOf(reads.alice), bob: idsOf(reads.bob) });
    await expect.poll(both).toEqual({ alice: [fromAlice.messageId], bob: [fromBob.messageId] });
    await expect.poll(() => server.store.messages.size).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(both()).toEqual({ alice: [fromAlice.messageId], bob: [fromBob.messageId] }); // nothing more
    // Two messages and two receipts passed through the backend, and that was all.
    expect(stored.map((e) => (e.expiresAt === undefined ? 'receipt' : 'message')).sort()).toEqual([
      'message',
      'message',
      'receipt',
      'receipt',
    ]);
  });

  it('waits for a sender who is away past a message’s lifetime, and is recognised by the device’s record', { timeout: 20_000 }, async () => {
    // Messages last 2 seconds here instead of a day: the receipt must outlast them.
    await server.close();
    server = await startLocalServer(0, '127.0.0.1', { messageTtlSeconds: 2 });
    const alice = await connect();
    const bob = generateIdentity();
    befriend(alice.identity, bob);
    const before = nowSeconds();
    const { messageId } = await alice.client.send(bob.deviceId, 'are you there?');
    await alice.client.close(); // alice is away — and the app that sent it is gone

    const bobClient = clientFor(bob);
    clients.push(bobClient);
    bobClient.onMessage((m) => void bobClient.markRead(m.from, [m.id]));
    await bobClient.connect();
    // The receipt waits for Alice; so does an ordinary message, for a while.
    await expect.poll(() => [...server.store.messages.values()].map((m) => m.to)).toEqual([alice.identity.deviceId]);
    await bobClient.send(alice.identity.deviceId, 'ordinary, and it will not wait');
    await new Promise((resolve) => setTimeout(resolve, 3500)); // past any message's lifetime
    expect(server.store.messages.size).toBe(1); // the receipt, alone

    // Alice is back, with a new app — and the record her device kept of what it sent.
    const again = clientFor(alice.identity);
    clients.push(again);
    const reads: ReadReceipt[] = [];
    const messages: IncomingMessage[] = [];
    again.onRead((r) => reads.push(r));
    again.onMessage((m) => messages.push(m));
    await again.connect();
    await expect.poll(() => reads.length).toBe(1);
    expect(reads[0]).toMatchObject({ from: bob.deviceId, name: 'XX', messages: [{ id: messageId }] });
    expect(reads[0]!.messages[0]!.sentAt).toBeGreaterThanOrEqual(before);
    expect(messages).toEqual([]); // the ordinary message expired; nothing else came
    await expect.poll(() => server.store.messages.size).toBe(0); // acknowledged: gone
  });

  it('stays on the server for an app that is not listening for receipts, until one is', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    bob.client.onMessage((m) => void bob.client.markRead(m.from, [m.id]));
    const { messageId } = await alice.client.send(bob.identity.deviceId, 'hello');
    await alice.client.close();
    await expect.poll(() => [...server.store.messages.values()].map((m) => m.to)).toEqual([alice.identity.deviceId]);

    // Like `cli contacts`: connects, listens to nothing.
    const quick = clientFor(alice.identity);
    clients.push(quick);
    await quick.connect();
    await quick.syncContacts(); // a round trip: the fetch has been answered by now
    await quick.close();
    expect(server.store.messages.size).toBe(1);

    const chat = clientFor(alice.identity);
    clients.push(chat);
    const reads: ReadReceipt[] = [];
    chat.onRead((r) => reads.push(r));
    await chat.connect();
    await expect.poll(() => idsOf(reads)).toEqual([messageId]);
  });

  it('is deleted, waiting or not, when the two stop being contacts', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    bob.client.onMessage((m) => void bob.client.markRead(m.from, [m.id]));
    await alice.client.send(bob.identity.deviceId, 'hello');
    await alice.client.close();
    await expect.poll(() => server.store.messages.size).toBe(1);
    await bob.client.removeContact(alice.identity.deviceId);
    expect(server.store.messages.size).toBe(0);
  });

  describe('and "> delete": the reader cannot take back having read', () => {
    // Each of these makes sure alice is gone — for the server, not just her app — before
    // bob reads: otherwise the receipt is handed to her last connection as it closes, is
    // delivered, and no "> delete" could have touched it anyway.
    const receiptsFor = (to: string) =>
      [...server.store.messages.values()].filter((m) => m.to === to && m.expiresAt === undefined);
    /** Waiting, and still deletable by an unsend if unsend deleted receipts: never delivered. */
    const waitingUndelivered = (to: string) =>
      receiptsFor(to).filter((m) => !server.store.delivered.has(m.id)).map((m) => m.id);
    /** Alice writes `texts` to bob, and goes — until the server no longer has her. */
    async function aliceWritesAndGoes(...texts: string[]) {
      const alice = await connect();
      const bob = generateIdentity();
      befriend(alice.identity, bob);
      const sent: string[] = [];
      for (const text of texts) sent.push((await alice.client.send(bob.deviceId, text)).messageId);
      await alice.client.close();
      await expect.poll(() => server.store.listConnections(alice.identity.deviceId)).toEqual([]);
      return { alice: alice.identity, bob, sent };
    }
    /** Bob connects, with `onMessage` as his app has it. */
    async function bobConnects(bob: Identity, onMessage: (client: TcClient, m: IncomingMessage) => void) {
      const client = clientFor(bob);
      clients.push(client);
      client.onMessage((m) => onMessage(client, m));
      await client.connect();
      return client;
    }
    const readsAll = (client: TcClient, m: IncomingMessage) => void client.markRead(m.from, [m.id]);
    /** Alice comes back: what she is told was read, and what she is given to read. */
    async function aliceBack(alice: Identity) {
      const client = clientFor(alice);
      clients.push(client);
      const reads: ReadReceipt[] = [];
      const messages: string[] = [];
      client.onRead((r) => reads.push(r));
      client.onMessage((m) => messages.push(m.text));
      await client.connect();
      await client.syncContacts(); // a round trip: the fetch has been answered by now
      return { reads, messages, ids: () => idsOf(reads) };
    }

    it('the scenario: B read A’s message, A is offline, B types "> delete" — A still learns it', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('dinner on friday?');
      const bobClient = await bobConnects(bob, readsAll);
      await expect.poll(() => waitingUndelivered(alice.deviceId)).toHaveLength(1);
      bobClient.unsend(alice.deviceId); // what "> delete" does
      await bobClient.syncContacts(); // a round trip: the unsend has been handled
      expect(waitingUndelivered(alice.deviceId)).toHaveLength(1);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
    });

    it('B cannot take it back by naming it either', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('dinner on friday?');
      const bobClient = await bobConnects(bob, readsAll);
      await expect.poll(() => waitingUndelivered(alice.deviceId)).toHaveLength(1);
      const [receiptId] = waitingUndelivered(alice.deviceId);
      bobClient.unsend(alice.deviceId, receiptId);
      await bobClient.syncContacts();
      expect(waitingUndelivered(alice.deviceId)).toEqual([receiptId]);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
    });

    it('whatever the order: "> delete" typed the moment the message is read, and again after', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('quick');
      const bobClient = await bobConnects(bob, (client, m) => {
        void client.markRead(m.from, [m.id]);
        client.unsend(m.from); // on its way before the receipt is
      });
      await expect.poll(() => waitingUndelivered(alice.deviceId)).toHaveLength(1);
      bobClient.unsend(alice.deviceId); // and after it
      await bobClient.syncContacts();
      expect(waitingUndelivered(alice.deviceId)).toHaveLength(1);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
    });

    it('still takes back B’s own waiting messages in the same "> delete" — only the receipt stays', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('dinner on friday?');
      const bobClient = await bobConnects(bob, readsAll);
      await expect.poll(() => waitingUndelivered(alice.deviceId)).toHaveLength(1);
      await bobClient.send(alice.deviceId, 'oops, wrong person');
      await bobClient.send(alice.deviceId, 'ignore that');
      expect([...server.store.messages.values()].filter((m) => m.to === alice.deviceId)).toHaveLength(3);
      bobClient.unsend(alice.deviceId);
      await bobClient.syncContacts();
      expect([...server.store.messages.values()].filter((m) => m.to === alice.deviceId)).toHaveLength(1);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
      expect(back.messages).toEqual([]); // the messages were taken back
    });

    it('keeps several receipts through several deletes, each reported once', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('one', 'two', 'three');
      const received: IncomingMessage[] = [];
      const bobClient = await bobConnects(bob, (_client, m) => received.push(m));
      await expect.poll(() => received.length).toBe(3);
      for (const m of received) {
        await bobClient.markRead(alice.deviceId, [m.id]);
        bobClient.unsend(alice.deviceId);
        bobClient.unsend(alice.deviceId, waitingUndelivered(alice.deviceId).at(-1));
      }
      await bobClient.syncContacts();
      expect(waitingUndelivered(alice.deviceId)).toHaveLength(3);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
    });

    it('keeps them from a reader who deletes on every connection, across reconnections', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('one', 'two');
      const first = await bobConnects(bob, (client, m) => {
        if (m.text === 'one') void client.markRead(m.from, [m.id]);
      });
      await expect.poll(() => waitingUndelivered(alice.deviceId)).toHaveLength(1);
      first.unsend(alice.deviceId);
      await first.syncContacts();
      await first.close();
      // 'two' was acknowledged but not read; reading it now is not possible on a new
      // client (D26) — what matters is that the first receipt outlives every delete
      const second = await bobConnects(bob, () => {});
      second.unsend(alice.deviceId);
      await second.syncContacts();
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual([sent[0]]);
    });

    it('on the phone too: read later, once on screen, then "Take back" — the receipt stays', async () => {
      const { alice, bob, sent } = await aliceWritesAndGoes('see you');
      const received: IncomingMessage[] = [];
      const phone = await bobConnects(bob, (_client, m) => received.push(m)); // acknowledged, not read
      await expect.poll(() => received.length).toBe(1);
      expect(receiptsFor(alice.deviceId)).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 100)); // the chat is opened a little later
      await phone.markRead(alice.deviceId, [received[0]!.id]); // on screen
      expect(waitingUndelivered(alice.deviceId)).toHaveLength(1);
      phone.unsend(alice.deviceId); // "Take back"
      await phone.syncContacts();
      expect(waitingUndelivered(alice.deviceId)).toHaveLength(1);
      const back = await aliceBack(alice);
      await expect.poll(back.ids).toEqual(sent);
    });
  });

  it('cannot be sent to someone who is no longer a contact', async () => {
    const alice = await connect();
    const bob = await connect();
    befriend(alice.identity, bob.identity);
    const received = nextMessage(bob.client);
    await alice.client.send(bob.identity.deviceId, 'bye');
    const message = await received;
    await alice.client.removeContact(bob.identity.deviceId);
    await expect.poll(() => bookOf(bob.identity).contacts.size).toBe(0);

    await expect(bob.client.markRead(alice.identity.deviceId, [message.id])).rejects.toBeInstanceOf(NotAContact);
  });
});

describe('client', () => {
  // Stands in for the server, to produce situations the real one only hits by timing.
  async function fakeServer(onFrame: (frame: string, socket: WebSocket) => void) {
    const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => fake.once('listening', resolve));
    const frames: string[] = [];
    fake.on('connection', (socket) =>
      socket.on('message', (data) => {
        frames.push(data.toString());
        onFrame(data.toString(), socket);
      }),
    );
    return {
      url: `ws://127.0.0.1:${(fake.address() as { port: number }).port}`,
      frames,
      close: () => {
        // Drop clients a failed test left open; otherwise closing waits for them and the
        // failure shows up only as a timeout.
        for (const client of fake.clients) client.terminate();
        return new Promise((resolve) => fake.close(resolve));
      },
    };
  }

  const alice = generateIdentity();
  const bob = generateIdentity();
  const carol = generateIdentity();
  // The fake server writes to bob as alice: bob met her, and she met him.
  beforeEach(() => befriendLocally(alice, bob));
  const envelope = (id: string, ciphertext = encryptFor(alice, bob.deviceId, { v: 1, text: id })) => ({
    type: 'message',
    envelope: { id, from: alice.deviceId, to: bob.deviceId, ciphertext, sentAt: 1_800_000_000, expiresAt: 1_800_086_400 },
  });

  it('asks for waiting messages on connect, reports each once and acknowledges each once', async () => {
    // A message sent while the receiver is connecting reaches it twice: live, and in the
    // answer to fetch. One it cannot decrypt is dropped and not acknowledged.
    const fake = await fakeServer((frame, socket) => {
      if (frame !== JSON.stringify({ action: 'fetch' })) return;
      for (const event of [
        envelope('m1'),
        envelope('m1'),
        envelope('m2'),
        envelope('m3', encryptFor(alice, carol.deviceId, { v: 1, text: 'for carol' })),
      ]) {
        socket.send(JSON.stringify(event));
      }
    });
    try {
      const client = clientFor(bob, fake.url);
      const received: string[] = [];
      client.onMessage((m) => received.push(m.id));
      await client.connect();

      await expect.poll(() => fake.frames.length).toBe(3);
      expect(received).toEqual(['m1', 'm2']);
      expect(fake.frames).toEqual([
        JSON.stringify({ action: 'fetch' }),
        JSON.stringify({ action: 'ack', messageId: 'm1' }),
        JSON.stringify({ action: 'ack', messageId: 'm2' }),
      ]);
      await client.close();
    } finally {
      await fake.close();
    }
  });

  it('acknowledges again, without showing again, a message that comes back on a later connection', async () => {
    // The first acknowledgement was lost with the connection, so the backend still has
    // the message and sends it again. The app already showed it.
    const fake = await fakeServer((frame, socket) => {
      if (frame === JSON.stringify({ action: 'fetch' })) socket.send(JSON.stringify(envelope('m1')));
    });
    try {
      const client = clientFor(bob, fake.url);
      const received: string[] = [];
      client.onMessage((m) => received.push(m.id));
      await client.connect();
      await expect.poll(() => fake.frames.length).toBe(2);
      await client.close();
      await client.connect();
      await expect.poll(() => fake.frames.length).toBe(4);

      expect(received).toEqual(['m1']);
      expect(fake.frames.filter((f) => f.includes('"ack"'))).toEqual([
        JSON.stringify({ action: 'ack', messageId: 'm1' }),
        JSON.stringify({ action: 'ack', messageId: 'm1' }),
      ]);
      await client.close();
    } finally {
      await fake.close();
    }
  });

  it('sends unsend for one message or for all, and gets no answer', async () => {
    const fake = await fakeServer(() => {});
    try {
      const client = clientFor(alice, fake.url);
      await client.connect();
      client.unsend(bob.deviceId, 'm1');
      client.unsend(bob.deviceId);
      await expect.poll(() => fake.frames.length).toBe(3);
      expect(fake.frames.slice(1).map((f) => JSON.parse(f))).toEqual([
        { action: 'unsend', to: bob.deviceId, messageId: 'm1' },
        { action: 'unsend', to: bob.deviceId },
      ]);
      await client.close();
    } finally {
      await fake.close();
    }
  });

  it('refuses to unsend when not connected', () => {
    expect(() => new TcClient(alice, 'ws://127.0.0.1:1').unsend(bob.deviceId)).toThrow('not connected');
  });

  it('shows nothing from a key it never met, and does not acknowledge it', async () => {
    // Properly encrypted and signed — by carol, whom bob never met.
    const fake = await fakeServer((frame, socket) => {
      if (frame !== JSON.stringify({ action: 'fetch' })) return;
      const fromCarol = envelope('c1', encryptFor(carol, bob.deviceId, { v: 1, text: 'hello' }));
      socket.send(JSON.stringify({ ...fromCarol, envelope: { ...fromCarol.envelope, from: carol.deviceId } }));
      socket.send(JSON.stringify(envelope('m1'))); // from alice, whom he met
    });
    try {
      const client = clientFor(bob, fake.url);
      const received: string[] = [];
      client.onMessage((m) => received.push(`${m.name}: ${m.id}`));
      await client.connect();
      await expect.poll(() => received).toEqual(['XX: m1']);
      // The acknowledgement travels after the message is shown: wait for it to land.
      await expect.poll(() => fake.frames.filter((f) => f.includes('"ack"'))).toEqual([
        JSON.stringify({ action: 'ack', messageId: 'm1' }),
      ]);
      expect(received).toEqual(['XX: m1']); // and carol's never was
      await client.close();
    } finally {
      await fake.close();
    }
  });

  it('does not acknowledge a message nobody was listening for', async () => {
    const fake = await fakeServer((frame, socket) => {
      if (frame === JSON.stringify({ action: 'fetch' })) {
        socket.send(JSON.stringify(envelope('m1')));
        socket.send(JSON.stringify({ type: 'sent', messageId: 'done' })); // marks the end
      }
    });
    try {
      const client = clientFor(bob, fake.url);
      await client.connect();
      await client.send(alice.deviceId, 'x'); // resolves on the marker, after m1 was handled
      expect(fake.frames.filter((f) => f.includes('"ack"'))).toEqual([]);
      await client.close();
    } finally {
      await fake.close();
    }
  });

  describe('read receipts (D26)', () => {
    /** A receipt from `from` to bob, naming `ids`, sent lasting: no expiry. */
    const receipt = (id: string, ids: string[], from = alice) => {
      const event = envelope(id, encryptFor(from, bob.deviceId, { v: 1, type: 'read', ids }));
      const { expiresAt: _lasting, ...rest } = event.envelope;
      return { ...event, envelope: { ...rest, from: from.deviceId } };
    };
    /** A message from `from` to bob. */
    const messageFrom = (from: Identity, id: string) => {
      const event = envelope(id, encryptFor(from, bob.deviceId, { v: 1, text: id }));
      return { ...event, envelope: { ...event.envelope, from: from.deviceId } };
    };
    /** Answers each `send` with ids s1, s2, …; `push` sends events to the client. */
    async function answeringServer() {
      let sends = 0;
      let socket: WebSocket | undefined;
      const fake = await fakeServer((frame, from) => {
        socket = from;
        if (JSON.parse(frame).action === 'send') from.send(JSON.stringify({ type: 'sent', messageId: `s${++sends}` }));
      });
      // Once the client's first frame (`fetch`) is in, the server can write to it — on its
      // latest connection, once it has one open.
      const push = async (...events: object[]) => {
        await expect.poll(() => socket?.readyState).toBe(WebSocket.OPEN);
        for (const event of events) socket!.send(JSON.stringify(event));
      };
      return { ...fake, push };
    }
    const acks = (frames: string[]) =>
      frames.map((f) => JSON.parse(f)).filter((f) => f.action === 'ack').map((f) => f.messageId);
    const sends = (frames: string[]) => frames.map((f) => JSON.parse(f)).filter((f) => f.action === 'send');
    const readBy = (receiver: Identity, frame: { ciphertext: string }) =>
      decryptFrom(receiver, bob.deviceId, frame.ciphertext) as ReadPayload;
    const reported = (receipts: ReadReceipt[]) => receipts.map((r) => [r.from, r.messages.map((m) => m.id)]);

    /** Bob, connected to a fake server, listening for everything. */
    async function bobOn(fake: Awaited<ReturnType<typeof answeringServer>>, sent: SentBook = sentBookOf(bob)) {
      const client = new TcClient(bob, fake.url, bookOf(bob), sent);
      const reads: ReadReceipt[] = [];
      const messages: IncomingMessage[] = [];
      client.onRead((r) => reads.push(r));
      client.onMessage((m) => messages.push(m));
      await client.connect();
      return { client, reads, messages };
    }

    it('records each message it sends, and to whom — never a receipt', async () => {
      const fake = await answeringServer();
      try {
        const { client } = await bobOn(fake);
        await fake.push(envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
        await client.send(alice.deviceId, 'a message'); // s1
        await client.markRead(alice.deviceId, ['m1']); // s2: a receipt
        const [message, sentReceipt] = sends(fake.frames);
        expect(message.lasting).toBeUndefined();
        expect(sentReceipt.lasting).toBe(true);
        const book = sentBookOf(bob);
        expect(await book.take(alice.deviceId, ['s1', 's2'])).toEqual([
          { id: 's1', to: alice.deviceId, sentAt: expect.any(Number) },
        ]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('believes a receipt only from someone in its own contact list — whatever the backend says', async () => {
      const fake = await answeringServer();
      try {
        const { client, reads } = await bobOn(fake);
        await client.send(alice.deviceId, 'to alice'); // s1
        // carol is no contact of bob's; the backend delivers her receipt anyway
        await fake.push(receipt('c1', ['s1'], carol), envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1']); // carol's: not even acknowledged
        expect(reads).toEqual([]);
        // bob's record is untouched: alice's own receipt still counts
        await fake.push(receipt('r1', ['s1']));
        await expect.poll(() => reported(reads)).toEqual([[alice.deviceId, ['s1']]]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('C sends a receipt for a message A sent to B: nothing changes for A', async () => {
      befriendLocally(bob, carol);
      const fake = await answeringServer();
      try {
        const { client, reads, messages } = await bobOn(fake); // bob is A here
        await client.send(alice.deviceId, 'to alice'); // s1, to alice (B)
        await fake.push(receipt('c1', ['s1'], carol)); // carol (C), a contact, says she read it
        await expect.poll(() => acks(fake.frames)).toEqual(['c1']);
        expect(reads).toEqual([]);
        expect(messages).toEqual([]);
        // the record is still alice's: her receipt counts, once
        await fake.push(receipt('r1', ['s1']));
        await expect.poll(() => reported(reads)).toEqual([[alice.deviceId, ['s1']]]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('B sends a receipt for an id A never sent: nothing happens', async () => {
      const fake = await answeringServer();
      try {
        const { client, reads, messages } = await bobOn(fake);
        await client.send(alice.deviceId, 'the one real message'); // s1
        await fake.push(receipt('r1', ['never-sent', 's999', 'm1']));
        await expect.poll(() => acks(fake.frames)).toEqual(['r1']);
        expect(reads).toEqual([]);
        expect(messages).toEqual([]);
        expect(sends(fake.frames)).toHaveLength(1); // bob sent nothing back
        // and the real one is still there for a real receipt
        await fake.push(receipt('r2', ['s1']));
        await expect.poll(() => reported(reads)).toEqual([[alice.deviceId, ['s1']]]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('has no receipt for a receipt: a receipt’s id is not believed, nor reported as read', async () => {
      const fake = await answeringServer();
      try {
        const { client, reads } = await bobOn(fake);
        await fake.push(envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
        await client.markRead(alice.deviceId, ['m1']); // bob's receipt: s1
        // alice answers bob's receipt with a receipt naming it
        await fake.push(receipt('r1', ['s1']));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'r1']);
        expect(reads).toEqual([]);
        // and bob will not say he read alice's receipt
        await client.markRead(alice.deviceId, ['r1']);
        expect(sends(fake.frames)).toHaveLength(1);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('ignores repeated receipts — the same one again, a new one naming the same id, after a restart', async () => {
      const fake = await answeringServer();
      try {
        const first = await bobOn(fake);
        await first.client.send(alice.deviceId, 'hello'); // s1
        await fake.push(
          receipt('r1', ['s1']),
          receipt('r1', ['s1']), // the same receipt, live and fetched
          receipt('r2', ['s1']), // another, naming it again
        );
        await expect.poll(() => acks(fake.frames)).toEqual(['r1', 'r2']);
        expect(reported(first.reads)).toEqual([[alice.deviceId, ['s1']]]);
        await first.client.close();

        // The app restarted: a new client, the same record of what was sent.
        const again = await bobOn(fake);
        await fake.push(receipt('r3', ['s1']));
        await expect.poll(() => acks(fake.frames)).toEqual(['r1', 'r2', 'r3']);
        expect(again.reads).toEqual([]);
        await again.client.close();
      } finally {
        await fake.close();
      }
    });

    it('recognises, after a restart, a message sent before it — from the record the device kept', async () => {
      const fake = await answeringServer();
      try {
        const first = await bobOn(fake);
        await first.client.send(alice.deviceId, 'before the restart'); // s1
        await first.client.close();
        const again = await bobOn(fake);
        await fake.push(receipt('r1', ['s1']));
        await expect.poll(() => reported(again.reads)).toEqual([[alice.deviceId, ['s1']]]);
        expect(again.reads[0]!.messages[0]!.sentAt).toBeGreaterThan(1_700_000_000);
        await again.client.close();
      } finally {
        await fake.close();
      }
    });

    it('forgets what it sent to a contact that ended: a receipt from them afterwards counts for nothing', async () => {
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'send') socket.send(JSON.stringify({ type: 'sent', messageId: 's1' }));
        if (action.action === 'remove') socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
      });
      try {
        const sent = sentBookOf(bob);
        const client = clientFor(bob, fake.url);
        await client.connect();
        await client.send(alice.deviceId, 'hello');
        await client.removeContact(alice.deviceId);
        expect(await sent.take(alice.deviceId, ['s1'])).toEqual([]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('never answers a receipt, so two devices cannot bounce them back and forth', async () => {
      befriendLocally(bob, carol);
      const fake = await answeringServer();
      try {
        const { client } = await bobOn(fake);
        await client.send(alice.deviceId, 'x'); // s1
        // whatever comes — receipts for real ids, unknown ids, its own receipt ids — bob
        // acknowledges and says nothing
        await fake.push(
          receipt('r1', ['s1']),
          receipt('r2', ['s1', 'r1']),
          receipt('r3', ['r2', 'r3']),
          receipt('c1', ['s1'], carol),
        );
        await expect.poll(() => acks(fake.frames)).toEqual(['r1', 'r2', 'r3', 'c1']);
        // an app that says everything it is shown is read, as the terminal does
        client.onMessage((m) => void client.markRead(m.from, [m.id]));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(sends(fake.frames)).toHaveLength(1); // only the message it sent
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('shows a message delivered again after a lost acknowledgement once, and says it read it once', async () => {
      // Not the sender misbehaving: the network lost the acknowledgement, so the backend
      // sends it again on the next connection.
      const fake = await answeringServer();
      try {
        const client = new TcClient(bob, fake.url, bookOf(bob), sentBookOf(bob));
        const shown: string[] = [];
        client.onMessage((m) => {
          shown.push(m.id);
          void client.markRead(m.from, [m.id]);
        });
        await client.connect();
        await fake.push(envelope('m1'));
        await expect.poll(() => sends(fake.frames)).toHaveLength(1);
        await client.close();
        await client.connect();
        await fake.push(envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'm1']);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(shown).toEqual(['m1']);
        expect(sends(fake.frames)).toHaveLength(1);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('leaves receipts on the backend when nobody listens for them', async () => {
      const fake = await answeringServer();
      try {
        const client = clientFor(bob, fake.url);
        client.onMessage(() => {});
        await client.connect();
        await fake.push(receipt('r1', ['s1']), envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(acks(fake.frames)).toEqual(['m1']); // the receipt waits for a client that listens
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('does not show a message asked to last — only a receipt may — and lets it go', async () => {
      const fake = await answeringServer();
      try {
        const { client, messages } = await bobOn(fake);
        const { expiresAt: _none, ...forever } = envelope('m1').envelope;
        await fake.push({ type: 'message', envelope: forever }, envelope('m2'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'm2']);
        expect(messages.map((m) => m.id)).toEqual(['m2']);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('says it read only what that contact sent it, each once, lasting, after acknowledging it', async () => {
      befriendLocally(bob, carol);
      const fake = await answeringServer();
      try {
        const { client } = await bobOn(fake);
        await fake.push(envelope('m1'), envelope('m2'), messageFrom(carol, 'c1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'm2', 'c1']);

        await client.markRead(alice.deviceId, ['m2', 'm1', 'm2', 'not-received', 'c1']);
        await client.markRead(alice.deviceId, ['m1']); // said already
        await client.markRead(carol.deviceId, ['m1']); // alice's, not carol's
        await client.markRead(alice.deviceId, []);

        const sent = sends(fake.frames);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ to: alice.deviceId, lasting: true });
        expect(readBy(alice, sent[0])).toEqual({ v: 1, type: 'read', ids: ['m2', 'm1'] });
        // The acknowledgements went first.
        const order = fake.frames.map((f) => JSON.parse(f).action);
        expect(order.lastIndexOf('ack')).toBeLessThan(order.indexOf('send'));
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('keeps what it could not report, to report it later', async () => {
      const fake = await answeringServer();
      try {
        const { client } = await bobOn(fake);
        await fake.push(envelope('m1'));
        await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
        await client.close();

        await expect(client.markRead(alice.deviceId, ['m1'])).rejects.toThrow('not connected');
        await client.connect();
        await client.markRead(alice.deviceId, ['m1']);
        const sent = sends(fake.frames);
        expect(sent).toHaveLength(1);
        expect(readBy(alice, sent[0])).toEqual({ v: 1, type: 'read', ids: ['m1'] });
        await client.close();
      } finally {
        await fake.close();
      }
    });

    // More than a receipt can name means more than a hundred messages, each decrypted by
    // the client: TweetNaCl takes about 20 ms for one on a slow machine (D23's speed note).
    it('splits a long receipt into several, each within what one can name', { timeout: 30_000 }, async () => {
      const fake = await answeringServer();
      try {
        const { client } = await bobOn(fake);
        const ids = Array.from({ length: READ_MAX_IDS + 20 }, (_, i) => `m${i}`);
        const ciphertext = encryptFor(alice, bob.deviceId, { v: 1, text: 'one of many' }); // once: it is slow
        await fake.push(...ids.map((id) => envelope(id, ciphertext)));
        await expect.poll(() => acks(fake.frames).length, { timeout: 25_000 }).toBe(ids.length);

        await client.markRead(alice.deviceId, ids);
        const parts = sends(fake.frames).map((f) => readBy(alice, f).ids);
        expect(parts.map((n) => n.length)).toEqual([READ_MAX_IDS, 20]);
        expect(parts.flat()).toEqual(ids);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('sends one message at a time, so that each answer is for the message it names', async () => {
      // On AWS each frame is handled on its own, and `sent` carries only an id: two in
      // flight could be answered the other way round, and a receipt mark the wrong line.
      const held: Array<(id: string) => void> = [];
      const fake = await fakeServer((frame, socket) => {
        if (JSON.parse(frame).action === 'send') {
          held.push((id) => socket.send(JSON.stringify({ type: 'sent', messageId: id })));
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        const first = client.send(alice.deviceId, 'first');
        const second = client.send(alice.deviceId, 'second');
        await expect.poll(() => held.length).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(held).toHaveLength(1); // the second waits for the first's answer

        held[0]!('id-1');
        expect(await first).toEqual({ messageId: 'id-1' });
        await expect.poll(() => held.length).toBe(2);
        held[1]!('id-2');
        expect(await second).toEqual({ messageId: 'id-2' });
        const texts = sends(fake.frames).map((f) => (decryptFrom(alice, bob.deviceId, f.ciphertext) as { text: string }).text);
        expect(texts).toEqual(['first', 'second']);
        // …and each id is recorded for the message it names
        const records = await sentBookOf(bob).take(alice.deviceId, ['id-1', 'id-2']);
        expect(records.map((r) => r.id)).toEqual(['id-1', 'id-2']);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('goes on sending after a message is refused, and records only what was accepted', async () => {
      let refused = false;
      const fake = await fakeServer((frame, socket) => {
        if (JSON.parse(frame).action !== 'send') return;
        if (!refused) {
          refused = true;
          socket.send(JSON.stringify({ type: 'error', code: 'not_a_contact' }));
        } else socket.send(JSON.stringify({ type: 'sent', messageId: 'm2' }));
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        const first = client.send(alice.deviceId, 'refused');
        const second = client.send(alice.deviceId, 'accepted');
        await expect(first).rejects.toEqual(new ServerError('not_a_contact'));
        expect(await second).toEqual({ messageId: 'm2' });
        expect((await sentBookOf(bob).take(alice.deviceId, ['m2'])).map((r) => r.id)).toEqual(['m2']);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    describe('for files (D26)', () => {
      const attachment = (n: number) => ({ id: `${n}`.padStart(43, 'F'), key: 'K'.repeat(43), check: 'C'.repeat(43), size: 10, name: `f${n}.png` });
      /** A file receipt from `from` to bob. */
      const downloaded = (id: string, ids: string[], from = alice) => {
        const event = envelope(id, encryptFor(from, bob.deviceId, { v: 1, type: 'downloaded', ids }));
        const { expiresAt: _lasting, ...rest } = event.envelope;
        return { ...event, envelope: { ...rest, from: from.deviceId } };
      };
      /** A message carrying a file, from `from` to bob. */
      const fileFrom = (from: Identity, id: string, n = 1) => {
        const event = envelope(id, encryptFor(from, bob.deviceId, { v: 1, text: '', file: attachment(n) }));
        return { ...event, envelope: { ...event.envelope, from: from.deviceId } };
      };
      /** Bob, listening for file receipts only. */
      async function bobWatchingFiles(fake: Awaited<ReturnType<typeof answeringServer>>) {
        const client = clientFor(bob, fake.url);
        const got: DownloadReceipt[] = [];
        const read: ReadReceipt[] = [];
        client.onDownloaded((r) => got.push(r));
        client.onRead((r) => read.push(r));
        client.onMessage(() => {});
        await client.connect();
        return { client, got, read, files: () => got.map((r) => [r.from, r.files.map((f) => [f.id, f.fileId])]) };
      }

      it('records the file each message carried, and reports it — its id, not the receipt’s word — once downloaded', async () => {
        const fake = await answeringServer();
        try {
          const { client, got, files } = await bobWatchingFiles(fake);
          await client.send(alice.deviceId, 'a photo', attachment(1)); // s1
          await fake.push(downloaded('d1', ['s1']));
          await expect.poll(files).toEqual([[alice.deviceId, [['s1', attachment(1).id]]]]);
          expect(got[0]).toMatchObject({ name: 'XX', files: [{ sentAt: expect.any(Number) }] });
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('keeps reading and downloading apart: one does not count as the other, each counts once', async () => {
        const fake = await answeringServer();
        try {
          const { client, read, files } = await bobWatchingFiles(fake);
          await client.send(alice.deviceId, 'a photo', attachment(1)); // s1
          await client.send(alice.deviceId, 'just text'); // s2
          await fake.push(
            receipt('r1', ['s1']), // read
            receipt('r2', ['s1']), // read again: nothing
            downloaded('d1', ['s2']), // s2 carried no file: nothing
          );
          await expect.poll(() => acks(fake.frames)).toEqual(['r1', 'r2', 'd1']);
          expect(reported(read)).toEqual([[alice.deviceId, ['s1']]]);
          expect(files()).toEqual([]);
          await fake.push(downloaded('d2', ['s1']), downloaded('d3', ['s1']), receipt('r3', ['s2']));
          await expect.poll(() => acks(fake.frames)).toEqual(['r1', 'r2', 'd1', 'd2', 'd3', 'r3']);
          expect(files()).toEqual([[alice.deviceId, [['s1', attachment(1).id]]]]);
          expect(reported(read)).toEqual([[alice.deviceId, ['s1']], [alice.deviceId, ['s2']]]);
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('for a file shared by several — one key for all — counts each receiver only for their own copy, one by one', async () => {
        befriendLocally(bob, carol);
        const fake = await answeringServer();
        try {
          const { client, files } = await bobWatchingFiles(fake);
          const shared = attachment(7);
          await client.send(alice.deviceId, '', shared); // s1, alice's copy
          await client.send(carol.deviceId, '', shared); // s2, carol's copy
          // carol holds the same key and file id; she names alice's copy, the file's id, then her own
          await fake.push(downloaded('c1', ['s1', shared.id], carol));
          await expect.poll(() => acks(fake.frames)).toEqual(['c1']);
          expect(files()).toEqual([]);
          await fake.push(downloaded('c2', ['s2'], carol));
          await expect.poll(files).toEqual([[carol.deviceId, [['s2', shared.id]]]]);
          await fake.push(downloaded('a1', ['s1']));
          await expect.poll(files).toEqual([
            [carol.deviceId, [['s2', shared.id]]],
            [alice.deviceId, [['s1', shared.id]]],
          ]);
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('believes a file receipt only from its own contact list, and never for ids it did not send', async () => {
        const fake = await answeringServer();
        try {
          const { client, files } = await bobWatchingFiles(fake);
          await client.send(alice.deviceId, '', attachment(1)); // s1
          await fake.push(downloaded('c1', ['s1'], carol), downloaded('d1', ['never-sent', 'm9']), envelope('m1'));
          await expect.poll(() => acks(fake.frames)).toEqual(['d1', 'm1']); // carol's not even acknowledged
          expect(files()).toEqual([]);
          await fake.push(downloaded('d2', ['s1']));
          await expect.poll(files).toEqual([[alice.deviceId, [['s1', attachment(1).id]]]]);
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('has no file receipt for a receipt, and never answers one', async () => {
        const fake = await answeringServer();
        try {
          const { client, files } = await bobWatchingFiles(fake);
          await fake.push(fileFrom(alice, 'm1'));
          await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
          await client.markDownloaded(alice.deviceId, ['m1']); // s1: bob's file receipt
          await fake.push(downloaded('d1', ['s1']), receipt('r1', ['s1']), downloaded('d2', ['d1', 'r1']));
          await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'd1', 'r1', 'd2']);
          await client.markDownloaded(alice.deviceId, ['d1', 'd2', 'r1']);
          await client.markRead(alice.deviceId, ['d1', 'd2']);
          expect(files()).toEqual([]);
          expect(sends(fake.frames)).toHaveLength(1);
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('says it downloaded only files that contact sent it, each once, lasting — and reading is another receipt', async () => {
        befriendLocally(bob, carol);
        const fake = await answeringServer();
        try {
          const { client } = await bobWatchingFiles(fake);
          await fake.push(fileFrom(alice, 'm1', 1), envelope('m2'), fileFrom(carol, 'c1', 2));
          await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'm2', 'c1']);
          await client.markDownloaded(alice.deviceId, ['m1', 'm2', 'c1', 'nope', 'm1']); // m2 had no file; c1 is carol's
          await client.markDownloaded(alice.deviceId, ['m1']); // said already
          await client.markRead(alice.deviceId, ['m1']); // reading is its own receipt
          const sent = sends(fake.frames);
          expect(sent.map((f) => [f.to, f.lasting])).toEqual([
            [alice.deviceId, true],
            [alice.deviceId, true],
          ]);
          expect(decryptFrom(alice, bob.deviceId, sent[0].ciphertext)).toEqual({ v: 1, type: 'downloaded', ids: ['m1'] });
          expect(decryptFrom(alice, bob.deviceId, sent[1].ciphertext)).toEqual({ v: 1, type: 'read', ids: ['m1'] });
          await client.close();
        } finally {
          await fake.close();
        }
      });

      it('takes file receipts with either listener, and leaves them on the backend with none', async () => {
        const fake = await answeringServer();
        try {
          const none = clientFor(bob, fake.url);
          none.onMessage(() => {});
          await none.connect();
          await fake.push(downloaded('d1', ['s1']), envelope('m1'));
          await expect.poll(() => acks(fake.frames)).toEqual(['m1']);
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(acks(fake.frames)).toEqual(['m1']);
          await none.close();

          const readsOnly = clientFor(bob, fake.url);
          readsOnly.onRead(() => {});
          await readsOnly.connect();
          await fake.push(downloaded('d1', ['s1']));
          await expect.poll(() => acks(fake.frames)).toEqual(['m1', 'd1']);
          await readsOnly.close();
        } finally {
          await fake.close();
        }
      });

      it('recognises a file sent before a restart, from the device’s record', async () => {
        const fake = await answeringServer();
        try {
          const first = await bobWatchingFiles(fake);
          await first.client.send(alice.deviceId, '', attachment(3)); // s1
          await first.client.close();
          const again = await bobWatchingFiles(fake);
          await fake.push(downloaded('d1', ['s1']));
          await expect.poll(again.files).toEqual([[alice.deviceId, [['s1', attachment(3).id]]]]);
          await again.client.close();
        } finally {
          await fake.close();
        }
      });

      it('after a contact ends, says nothing either way: no file receipt sent, none reported', async () => {
        const fake = await fakeServer((frame, socket) => {
          const action = JSON.parse(frame);
          if (action.action === 'fetch') socket.send(JSON.stringify(fileFrom(alice, 'm1')));
          if (action.action === 'send') socket.send(JSON.stringify({ type: 'sent', messageId: 's1' }));
          if (action.action === 'remove') socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
        });
        try {
          const client = clientFor(bob, fake.url);
          const got: DownloadReceipt[] = [];
          const read: ReadReceipt[] = [];
          client.onDownloaded((r) => got.push(r));
          client.onRead((r) => read.push(r));
          client.onMessage(() => {});
          await client.connect();
          await expect.poll(() => fake.frames.filter((f) => f.includes('"ack"'))).toHaveLength(1);
          await client.send(alice.deviceId, '', attachment(1)); // s1, sent to alice
          await client.removeContact(alice.deviceId);
          // bob has alice's file, and reads her message — but they are no longer contacts
          await expect(client.markDownloaded(alice.deviceId, ['m1'])).rejects.toBeInstanceOf(NotAContact);
          await expect(client.markRead(alice.deviceId, ['m1'])).rejects.toBeInstanceOf(NotAContact);
          expect(fake.frames.filter((f) => f.includes('"send"'))).toHaveLength(1); // only the file message
          // what bob sent alice is forgotten: nothing of hers could count any more
          expect(await sentBookOf(bob).take(alice.deviceId, ['s1'], 'downloaded')).toEqual([]);
          expect(got).toEqual([]);
          expect(read).toEqual([]);
          await client.close();
        } finally {
          await fake.close();
        }
      });
    });
  });

  describe('when the backend lies about an invitation', () => {
    it('believes only an invitee whose MAC was made with the secret, and only once', async () => {
      // Plays a backend that answers `invite` honestly, then — when the test sends a
      // message, once it knows the secret — relays whatever `invitee` events a
      // dishonest or compromised backend could.
      let events: object[] = [];
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'invite') {
          socket.send(JSON.stringify({ type: 'invited', tokenId: action.tokenId, expiresIn: 20 }));
        }
        if (action.action === 'send') {
          for (const event of events) socket.send(JSON.stringify(event));
          socket.send(JSON.stringify({ type: 'sent', messageId: 'done' })); // marks the end
        }
      });
      try {
        const client = clientFor(alice, fake.url);
        const invitees: Contact[] = [];
        let forged = 0;
        client.onInvitee((invitee) => invitees.push(invitee));
        client.onForgedInvitee(() => forged++);
        await client.connect();
        const { invitation } = await client.invite('AZ', together);
        const key = invitationKey(invitation.secret, 'room 1');
        const tokenId = invitationTokenId(key);
        const real = invitationMac(key, alice.deviceId, bob.deviceId, 'BB');
        const invitee = (over: object) => ({
          type: 'invitee', tokenId, invitee: bob.deviceId, initials: 'BB', mac: real, ...over,
        });
        events = [
          invitee({ invitee: carol.deviceId }), // bob's MAC, carol's key: swapped
          invitee({ initials: 'XX' }), // initials changed
          invitee({ mac: 'A'.repeat(43) }), // made up
          // made with the code alone, from another room
          invitee({ mac: invitationMac(invitationKey(invitation.secret, 'room 2'), alice.deviceId, bob.deviceId, 'BB') }),
          invitee({ tokenId: 'U'.repeat(43) }), // not an invitation of ours
          invitee({}), // the real one
          invitee({}), // and again
        ];
        await client.send(bob.deviceId, 'x'); // resolves on the marker, after all of them
        expect(invitees).toEqual([{ deviceId: bob.deviceId, initials: 'XX', label: 'XX' }]); // met before: unchanged
        // The four sealed with another key were reported; the stranger's token was not ours.
        expect(forged).toBe(4);
        expect(bookOf(alice).contacts.get(carol.deviceId)).toBeUndefined(); // the swapped-in key
        expect(bookOf(alice).contacts.get(bob.deviceId)?.label).toBe('XX'); // met before: left as it was
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('refuses an answer to accept that names another inviter', async () => {
      const fake = await fakeServer((frame, socket) => {
        if (JSON.parse(frame).action === 'accept') {
          socket.send(JSON.stringify({ type: 'accepted', inviter: carol.deviceId, initials: 'CC' }));
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        await expect(
          client.accept({ inviter: alice.deviceId, secret: newInvitationSecret() }, 'BB', together),
        ).rejects.toThrow('someone else');
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('gives each answer to the request it is for, when two answers cross', async () => {
      // On AWS each frame is handled on its own: the second may be answered first.
      let held: (() => void) | undefined;
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'send') held = () => socket.send(JSON.stringify({ type: 'sent', messageId: 'm1' }));
        if (action.action === 'contacts') {
          socket.send(JSON.stringify({ type: 'contacts', contacts: [alice.deviceId] }));
          held?.();
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        const sent = client.send(alice.deviceId, 'hi');
        await expect.poll(() => held).toBeDefined();
        const synced = client.syncContacts();
        expect(await synced).toBe('synced');
        expect(await sent).toEqual({ messageId: 'm1' });
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('gives a refusal to the request it is about, not to the one in front', async () => {
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'send') socket.send(JSON.stringify({ type: 'error', code: 'not_a_contact' }));
        if (action.action === 'contacts') {
          setTimeout(() => socket.send(JSON.stringify({ type: 'contacts', contacts: [alice.deviceId] })), 50);
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        const synced = client.syncContacts(); // asked first, answered last
        const sent = client.send(alice.deviceId, 'hi');
        await expect(sent).rejects.toEqual(new ServerError('not_a_contact'));
        expect(await synced).toBe('synced');
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('gives up a request that is never answered, and ignores its answer if it comes late', async () => {
      let late: (() => void) | undefined;
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action !== 'remove') return;
        if (!late) late = () => socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
        else socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const first = client.removeContact(alice.deviceId);
        await expect.poll(() => late).toBeDefined();
        vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
        await expect(first).rejects.toThrow('no answer from the server');
        vi.useRealTimers();
        expect(bookOf(bob).contacts.size).toBe(1); // not answered, so not forgotten

        late!(); // the old answer arrives, then a new request is made and answered
        await new Promise((resolve) => setTimeout(resolve, 50));
        await client.removeContact(alice.deviceId);
        expect(bookOf(bob).contacts.size).toBe(0);
        await client.close();
      } finally {
        vi.useRealTimers();
        await fake.close();
      }
    });

    it('rejects a request answered with the wrong kind of reply', async () => {
      const fake = await fakeServer((frame, socket) => {
        if (JSON.parse(frame).action === 'invite') socket.send(JSON.stringify({ type: 'sent', messageId: 'm1' }));
      });
      try {
        const client = clientFor(alice, fake.url);
        await client.connect();
        await expect(client.invite('AZ', together)).rejects.toThrow('expected invited, got sent');
        await client.close();
      } finally {
        await fake.close();
      }
    });
  });

  it('never sends the room, or the secret, to the backend', async () => {
    const room = 'kitchen-7f3a';
    const fake = await fakeServer((frame, socket) => {
      const action = JSON.parse(frame);
      if (action.action === 'invite') {
        socket.send(JSON.stringify({ type: 'invited', tokenId: action.tokenId, expiresIn: 20 }));
      }
      if (action.action === 'accept') {
        socket.send(JSON.stringify({ type: 'accepted', inviter: alice.deviceId, initials: 'AZ' }));
      }
    });
    try {
      const inviter = clientFor(alice, fake.url);
      const invitee = clientFor(bob, fake.url);
      await inviter.connect();
      await invitee.connect();
      const { invitation } = await inviter.invite('AZ', sideBySide(room));
      await invitee.accept(invitation, 'BB', sideBySide(room));

      const sent = fake.frames.join('\n');
      expect(sent).toContain('"invite"');
      expect(sent).toContain('"accept"');
      expect(sent).not.toContain(room);
      expect(sent).not.toContain(invitation.secret);
      // …yet the room decides the token id: another room gives another one.
      const tokenIds = fake.frames.map((f) => JSON.parse(f).tokenId).filter(Boolean);
      expect(new Set(tokenIds).size).toBe(1);
      expect(tokenIds[0]).not.toBe(invitationTokenId(invitationKey(invitation.secret, 'elsewhere')));
      await inviter.close();
      await invitee.close();
    } finally {
      await fake.close();
    }
  });

  describe('following the backend on removals, and only on removals', () => {
    it('never adds a contact, whatever the backend lists or announces', async () => {
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'contacts') {
          socket.send(JSON.stringify({ type: 'contact_removed', contact: carol.deviceId })); // not ours
          socket.send(JSON.stringify({ type: 'contacts', contacts: [alice.deviceId, carol.deviceId] }));
        }
        if (action.action === 'remove') socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
      });
      try {
        const client = clientFor(bob, fake.url);
        const dropped: string[] = [];
        client.onContactRemoved((id) => dropped.push(id));
        await client.connect();
        await client.syncContacts();
        expect([...bookOf(bob).contacts.keys()]).toEqual([alice.deviceId]); // carol not added
        expect(dropped).toEqual([]);
        // …and the backend is asked to end the contact this device never made.
        expect(fake.frames.map((f) => JSON.parse(f))).toContainEqual({ action: 'remove', contact: carol.deviceId });
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('keeps a contact added while the answer to a sync was on its way', async () => {
      // The backend's list was read before bob accepted alice's invitation; it arrives after.
      let secret = '';
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'invite') {
          socket.send(JSON.stringify({ type: 'invited', tokenId: action.tokenId, expiresIn: 20 }));
        }
        if (action.action === 'contacts') {
          const key = invitationKey(secret, 'room 1');
          const mac = invitationMac(key, carol.deviceId, bob.deviceId, 'BB');
          socket.send(JSON.stringify({ type: 'invitee', tokenId: invitationTokenId(key), invitee: bob.deviceId, initials: 'BB', mac }));
          socket.send(JSON.stringify({ type: 'contacts', contacts: [] })); // from before
        }
      });
      try {
        const client = clientFor(carol, fake.url);
        await client.connect();
        secret = (await client.invite('CC', together)).invitation.secret;
        await client.syncContacts();
        expect([...bookOf(carol).contacts.keys()]).toEqual([bob.deviceId]);
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('does not end a contact the backend lists while an invitation of its own is open', async () => {
      // It may be the acceptance of that very invitation, known to the backend first.
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'invite') {
          socket.send(JSON.stringify({ type: 'invited', tokenId: action.tokenId, expiresIn: 20 }));
        }
        if (action.action === 'contacts') {
          socket.send(JSON.stringify({ type: 'contacts', contacts: [alice.deviceId, carol.deviceId] }));
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        await client.invite('BB', together);
        await client.syncContacts();
        expect(fake.frames.map((f) => JSON.parse(f).action)).not.toContain('remove');
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('has forgotten the contact by the time removeContact returns, push or no push', async () => {
      const fake = await fakeServer((frame, socket) => {
        const action = JSON.parse(frame);
        if (action.action === 'remove') socket.send(JSON.stringify({ type: 'removed', contact: action.contact }));
      });
      try {
        const client = clientFor(bob, fake.url);
        await client.connect();
        await client.removeContact(alice.deviceId);
        expect(bookOf(bob).contacts.size).toBe(0);
        expect(fake.frames.map((f) => JSON.parse(f))).toContainEqual({ action: 'remove', contact: alice.deviceId });
        await client.close();
      } finally {
        await fake.close();
      }
    });

    it('drops a contact the backend says was removed, once, telling the listener once', async () => {
      const fake = await fakeServer((frame, socket) => {
        if (JSON.parse(frame).action === 'fetch') {
          socket.send(JSON.stringify({ type: 'contact_removed', contact: alice.deviceId }));
          socket.send(JSON.stringify({ type: 'contact_removed', contact: alice.deviceId }));
        }
      });
      try {
        const client = clientFor(bob, fake.url);
        const dropped: string[] = [];
        client.onContactRemoved((id) => dropped.push(id));
        await client.connect();
        await expect.poll(() => bookOf(bob).contacts.size).toBe(0);
        expect(dropped).toEqual([alice.deviceId]);
        await client.close();
      } finally {
        await fake.close();
      }
    });
  });
});
