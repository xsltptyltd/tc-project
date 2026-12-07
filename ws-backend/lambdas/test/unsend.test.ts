// A sender taking back messages that have not been delivered yet (D17).
import { describe, expect, it } from 'vitest';
import { FILE_LINK_TTL_SECONDS, INVITATION_TTL_SECONDS, MESSAGE_TTL_SECONDS, type ServerEvent } from 'tc-protocol';
import { DynamoStore } from '../src/adapters/dynamodb-store';
import { MemoryStore } from '../src/adapters/memory-store';
import { onConnect, onDisconnect } from '../src/core/connections';
import type { Deps } from '../src/core/ports';
import { onMessage } from '../src/core/router';
import { FakeDynamoDB } from './fake-dynamodb';
import { newDevice, testDeps } from './helpers';

const NOW = 1_800_000_000;

const alice = newDevice().deviceId;
const bob = newDevice().deviceId;
const carol = newDevice().deviceId;
const send = (to: string) => JSON.stringify({ action: 'send', to, ciphertext: 'c2VjcmV0' });
const unsend = (to: string, messageId?: string) => JSON.stringify({ action: 'unsend', to, messageId });
const fetchFrame = JSON.stringify({ action: 'fetch' });
const ack = (messageId: string) => JSON.stringify({ action: 'ack', messageId });

/** Alice online; Bob and Carol offline. */
async function aliceOnline() {
  const t = testDeps({ contacts: [alice, bob, carol] });
  await onConnect(t.deps, 'conn-a', alice);
  return t;
}

const deliveredTo = (t: ReturnType<typeof testDeps>, connectionId: string) =>
  t.eventsFor(connectionId).flatMap((e) => (e.type === 'message' ? [e.envelope.id] : []));

describe('taking back an undelivered message', () => {
  it('deletes it, so the receiver never gets it', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));
    await onConnect(t.deps, 'conn-b', bob);
    await onMessage(t.deps, 'conn-b', fetchFrame);

    expect(t.store.messages.size).toBe(0);
    expect(deliveredTo(t, 'conn-b')).toEqual([]);
  });

  it('with a message id, deletes only that message', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));

    expect([...t.store.messages.keys()]).toEqual(['m2']);
  });

  it('without a message id, deletes all of them to that receiver — and only to that receiver', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onMessage(t.deps, 'conn-a', send(bob));
    await onMessage(t.deps, 'conn-a', send(carol));

    await onMessage(t.deps, 'conn-a', unsend(bob));

    expect([...t.store.messages.keys()]).toEqual(['m3']);
  });

  it('answers nothing, to anyone', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    const before = t.posted.length;

    await onMessage(t.deps, 'conn-a', unsend(bob));

    expect(t.posted.length).toBe(before);
  });

  it('is harmless when repeated, or when there is nothing to take back', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));
    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));
    await onMessage(t.deps, 'conn-a', unsend(bob, 'no-such-message'));
    await onMessage(t.deps, 'conn-a', unsend(carol));

    expect(t.eventsFor('conn-a')).toEqual([{ type: 'sent', messageId: 'm1' }]);
  });

  it('keeps nothing about the deleted message', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onMessage(t.deps, 'conn-a', unsend(bob));
    expect(t.store.messages.size).toBe(0);
    expect(t.store.delivered.size).toBe(0);
  });
});

describe('only one’s own messages', () => {
  it('cannot take back someone else’s message to the same receiver', async () => {
    const t = await aliceOnline();
    await onConnect(t.deps, 'conn-c', carol);
    await onMessage(t.deps, 'conn-a', send(bob)); // m1, alice → bob
    await onMessage(t.deps, 'conn-c', send(bob)); // m2, carol → bob

    await onMessage(t.deps, 'conn-c', unsend(bob, 'm1'));
    await onMessage(t.deps, 'conn-c', unsend(bob));

    expect([...t.store.messages.keys()]).toEqual(['m1']);
  });

  it('cannot be used by the receiver to delete what was sent to them', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onConnect(t.deps, 'conn-b', bob);

    await onMessage(t.deps, 'conn-b', unsend(bob, 'm1'));
    await onMessage(t.deps, 'conn-b', unsend(alice, 'm1'));

    expect(t.store.messages.has('m1')).toBe(true);
  });

  it('does not reach a message by naming the wrong receiver', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(carol, 'm1'));

    expect(t.store.messages.has('m1')).toBe(true);
  });

  it('refuses a connection it does not know', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'stranger', unsend(bob, 'm1'));

    expect(t.eventsFor('stranger')).toEqual([{ type: 'error', code: 'unknown_connection' }]);
    expect(t.store.messages.has('m1')).toBe(true);
  });
});

describe('delivered messages cannot be taken back', () => {
  it('not one delivered live, while the receiver was online', async () => {
    const t = await aliceOnline();
    await onConnect(t.deps, 'conn-b', bob);
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));

    expect(deliveredTo(t, 'conn-b')).toEqual(['m1']);
    expect(t.store.messages.has('m1')).toBe(true); // until bob acknowledges it
  });

  it('not one delivered by a fetch and not acknowledged: it comes again', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onConnect(t.deps, 'conn-b1', bob);
    await onMessage(t.deps, 'conn-b1', fetchFrame);
    await onDisconnect(t.deps, 'conn-b1');

    await onMessage(t.deps, 'conn-a', unsend(bob));
    await onConnect(t.deps, 'conn-b2', bob);
    await onMessage(t.deps, 'conn-b2', fetchFrame);

    expect(deliveredTo(t, 'conn-b2')).toEqual(['m1']);
  });

  it('takes back the undelivered ones and leaves the delivered ones', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob)); // m1
    await onConnect(t.deps, 'conn-b', bob);
    await onMessage(t.deps, 'conn-b', fetchFrame); // m1 delivered
    await onDisconnect(t.deps, 'conn-b');
    await onMessage(t.deps, 'conn-a', send(bob)); // m2, bob offline again

    await onMessage(t.deps, 'conn-a', unsend(bob));

    expect([...t.store.messages.keys()]).toEqual(['m1']);
  });

  it('not one whose delivery was attempted to a connection that had gone', async () => {
    // Marking comes before posting, so nothing the receiver may have can be taken back;
    // the price is that this one, which did not arrive, cannot be either.
    const t = await aliceOnline();
    await onConnect(t.deps, 'conn-b', bob);
    t.gone.add('conn-b');
    await onMessage(t.deps, 'conn-a', send(bob));

    await onMessage(t.deps, 'conn-a', unsend(bob));

    expect(t.store.messages.has('m1')).toBe(true);
  });

  it('a message taken back while a fetch was under way is not delivered by it', async () => {
    const t = await aliceOnline();
    await onMessage(t.deps, 'conn-a', send(bob));
    await onConnect(t.deps, 'conn-b', bob);
    // Alice's unsend lands between the fetch listing the message and delivering it.
    const list = t.store.listMessages.bind(t.store);
    t.store.listMessages = async (...args) => {
      const listed = await list(...args);
      await onMessage(t.deps, 'conn-a', unsend(bob));
      return listed;
    };

    await onMessage(t.deps, 'conn-b', fetchFrame);

    expect(deliveredTo(t, 'conn-b')).toEqual([]);
    expect(t.store.messages.size).toBe(0);
  });

  it('the sender sees exactly the same whether or not the message had been delivered', async () => {
    const delivered = await aliceOnline();
    await onConnect(delivered.deps, 'conn-b', bob);
    await onMessage(delivered.deps, 'conn-a', send(bob));
    await onMessage(delivered.deps, 'conn-a', unsend(bob, 'm1'));

    const undelivered = await aliceOnline();
    await onMessage(undelivered.deps, 'conn-a', send(bob));
    await onMessage(undelivered.deps, 'conn-a', unsend(bob, 'm1'));

    expect(delivered.eventsFor('conn-a')).toEqual(undelivered.eventsFor('conn-a'));
  });

  it('and once acknowledged there is nothing left to take back', async () => {
    const t = await aliceOnline();
    await onConnect(t.deps, 'conn-b', bob);
    await onMessage(t.deps, 'conn-a', send(bob));
    await onMessage(t.deps, 'conn-b', ack('m1'));

    await onMessage(t.deps, 'conn-a', unsend(bob, 'm1'));

    expect(t.store.messages.size).toBe(0);
    expect(t.store.delivered.size).toBe(0);
  });
});

// A read receipt (D26) is sent lasting, and waits for its receiver however long. Taking
// back is for messages: the one who read must not be able to cancel having said so —
// neither with "> delete", which takes back everything not yet delivered, nor by naming
// the receipt. Run on both stores: the rule is each store's to keep.
describe.each([
  ['in memory', () => new MemoryStore(() => NOW)],
  ['on DynamoDB (stand-in client)', () => new DynamoStore('table', new FakeDynamoDB(2))],
])('a read receipt cannot be taken back (D26) — a store %s', (_name, newStore) => {
  const receipt = (to: string) => JSON.stringify({ action: 'send', to, ciphertext: 'cmVhZA', lasting: true });

  /** alice, bob and carol, contacts of one another, all offline; ids m1, m2, … */
  async function world() {
    const clock = { now: NOW };
    const store = newStore();
    const posted: Array<{ connectionId: string; event: ServerEvent }> = [];
    let nextId = 1;
    const deps: Deps = {
      store,
      contacts: store,
      now: () => clock.now,
      newId: () => `m${nextId++}`,
      messageTtlSeconds: MESSAGE_TTL_SECONDS,
      invitationTtlSeconds: INVITATION_TTL_SECONDS,
      fileLinkTtlSeconds: FILE_LINK_TTL_SECONDS,
      transport: {
        async post(connectionId, event) {
          posted.push({ connectionId, event });
          return true;
        },
      },
    };
    let token = 0;
    for (const [inviter, invitee] of [[alice, bob], [alice, carol], [bob, carol]] as const) {
      const tokenId = String(++token).padStart(43, 'T');
      await store.putInvitation({ tokenId, inviter, initials: 'AZ', expiresAt: NOW + 20 });
      await store.acceptInvitation(tokenId, { inviter, invitee }, NOW);
    }
    const frame = (connectionId: string, action: object) => onMessage(deps, connectionId, JSON.stringify(action));
    const raw = (connectionId: string, body: string) => onMessage(deps, connectionId, body);
    /** What `deviceId` gets when it connects and fetches, as ids. */
    const collect = async (connectionId: string, deviceId: string) => {
      await onConnect(deps, connectionId, deviceId);
      await frame(connectionId, { action: 'fetch' });
      return posted.flatMap((p) => (p.connectionId === connectionId && p.event.type === 'message' ? [p.event.envelope.id] : []));
    };
    /** Alice writes to bob and goes; bob fetches and acknowledges: he has it, and has read it. */
    const bobReadsAlice = async () => {
      await onConnect(deps, 'a', alice);
      await raw('a', send(bob)); // m1
      await onDisconnect(deps, 'a');
      await onConnect(deps, 'b', bob);
      await frame('b', { action: 'fetch' });
      await frame('b', { action: 'ack', messageId: 'm1' });
    };
    return { deps, store, clock, posted, frame, raw, collect, bobReadsAlice };
  }

  it('the scenario: B read A’s message, A is offline, B types "> delete" — A still learns B read it', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2, waiting for alice
    await w.raw('b', unsend(alice)); // "> delete"
    expect(await w.collect('a2', alice)).toEqual(['m2']);
  });

  it('cannot be taken back by naming it, though its sender was told its id', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2
    const answer = w.posted.filter((p) => p.connectionId === 'b').at(-1)!.event;
    expect(answer).toEqual({ type: 'sent', messageId: 'm2' });
    await w.raw('b', unsend(alice, 'm2'));
    expect(await w.collect('a2', alice)).toEqual(['m2']);
  });

  it('takes back the messages, and leaves the receipts, in one "> delete"', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', send(alice)); // m2, a message
    await w.raw('b', receipt(alice)); // m3
    await w.raw('b', send(alice)); // m4, a message
    await w.raw('b', receipt(alice)); // m5
    await w.raw('b', unsend(alice));
    expect(await w.collect('a2', alice)).toEqual(['m3', 'm5']);
  });

  it('still takes back one message by its id, beside a receipt', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2
    await w.raw('b', send(alice)); // m3
    await w.raw('b', unsend(alice, 'm3'));
    await w.raw('b', unsend(alice, 'm2'));
    expect(await w.collect('a2', alice)).toEqual(['m2']);
  });

  it('survives "> delete" typed again and again, between more messages and receipts', async () => {
    const w = await world();
    await w.bobReadsAlice();
    const receipts: string[] = [];
    for (let round = 0; round < 4; round++) {
      await w.raw('b', receipt(alice));
      receipts.push(`m${2 + round * 2}`);
      await w.raw('b', send(alice));
      await w.raw('b', unsend(alice));
      await w.raw('b', unsend(alice));
    }
    for (const id of receipts) await w.raw('b', unsend(alice, id));
    expect(await w.collect('a2', alice)).toEqual(receipts);
  });

  it('survives "> delete" however long the sender is away — past any message’s lifetime', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2
    await w.raw('b', send(alice)); // m3, expires in a day
    w.clock.now += 30 * 24 * 60 * 60;
    await w.raw('b', unsend(alice));
    await w.raw('b', unsend(alice, 'm2'));
    expect(await w.collect('a2', alice)).toEqual(['m2']);
  });

  it('gives its sender the same answer as for anything else — none — so he cannot tell it stayed', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice));
    const before = w.posted.length;
    await w.raw('b', unsend(alice));
    await w.raw('b', unsend(alice, 'm2'));
    await w.raw('b', unsend(alice, 'no-such-message'));
    expect(w.posted.length).toBe(before);
  });

  it('cannot be taken back by anyone else either: a third contact, or its receiver by unsend', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2
    await onConnect(w.deps, 'c', carol);
    await w.raw('c', unsend(alice, 'm2'));
    await w.raw('c', unsend(alice));
    await onConnect(w.deps, 'a-early', alice);
    await w.raw('a-early', unsend(bob, 'm2'));
    await w.raw('a-early', unsend(alice, 'm2'));
    await onDisconnect(w.deps, 'a-early');
    // a-early did not fetch: nothing was delivered to alice yet
    expect(await w.collect('a2', alice)).toEqual(['m2']);
  });

  it('keeps each of several readers’ receipts, whoever deletes', async () => {
    const w = await world();
    await onConnect(w.deps, 'a', alice);
    await w.raw('a', send(bob)); // m1
    await w.raw('a', send(carol)); // m2
    await onDisconnect(w.deps, 'a');
    await onConnect(w.deps, 'b', bob);
    await onConnect(w.deps, 'c', carol);
    await w.raw('b', receipt(alice)); // m3
    await w.raw('c', receipt(alice)); // m4
    await w.raw('b', unsend(alice));
    await w.raw('c', unsend(alice));
    expect(await w.collect('a2', alice)).toEqual(['m3', 'm4']);
  });

  it('still goes the ways it always could: its receiver acknowledging it, or the contact ending (D21)', async () => {
    const w = await world();
    await w.bobReadsAlice();
    await w.raw('b', receipt(alice)); // m2
    expect(await w.collect('a2', alice)).toEqual(['m2']);
    await w.frame('a2', { action: 'ack', messageId: 'm2' });
    expect(await w.collect('a3', alice)).toEqual([]);

    await w.raw('b', receipt(alice)); // m3
    await w.frame('b', { action: 'remove', contact: alice });
    expect(await w.collect('a4', alice)).toEqual([]);
  });
});
