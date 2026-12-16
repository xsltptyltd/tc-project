// After a group exists (design/DECISIONS.md D29): the members check that it is one group, once,
// when it is created; a message says it was said in a group, as a label, never as a permission;
// a group has a nickname on one device only; a member leaves, and the creator deletes.
// Through the local server, with each device's own books.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAuthToken,
  encryptFor,
  generateIdentity,
  groupFingerprint,
  groupMemberTag,
  groupRef,
  init,
  type Identity,
} from 'tc-crypto';
import type { DeviceId, Payload } from 'tc-protocol';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  groupKey,
  GroupNicknameRefused,
  GroupRefused,
  MemoryContactBook,
  memoryGroupBook,
  memoryInvitationBook,
  memoryProposalBook,
  memorySentBook,
  TcClient,
  type GroupBook,
  type GroupChange,
  type GroupInvitation,
  type IncomingMessage,
  type InvitationBook,
  type InvitationView,
  type ProposalBook,
  type SentBook,
} from '../src';

beforeAll(() => init());

interface Person {
  label: string;
  identity: Identity;
  client: TcClient;
  invitations: GroupInvitation[];
  results: Array<{ invitation: InvitationView; result: 'created' | 'cancelled' }>;
  changes: GroupChange[];
  messages: IncomingMessage[];
}

describe('groups after they are created', () => {
  let server: LocalServer;
  const clients: TcClient[] = [];
  const devices = new Map<
    string,
    { contacts: MemoryContactBook; sent: SentBook; proposals: ProposalBook; invitations: InvitationBook; groups: GroupBook }
  >();
  const deviceOf = (identity: Identity) => {
    let device = devices.get(identity.deviceId);
    if (!device) {
      device = {
        contacts: new MemoryContactBook(),
        sent: memorySentBook(),
        proposals: memoryProposalBook(),
        invitations: memoryInvitationBook(groupKey),
        groups: memoryGroupBook(groupKey),
      };
      devices.set(identity.deviceId, device);
    }
    return device;
  };

  function clientOf(p: Person): TcClient {
    const device = deviceOf(p.identity);
    const client = new TcClient(p.identity, server.url, device.contacts, device.sent, device.proposals, device.invitations, device.groups);
    clients.push(client);
    client.setOwnInitials(p.label as never);
    client.onGroupInvite((i) => p.invitations.push(i));
    client.onGroupStatus(() => {});
    client.onGroupResult((invitation, result) => p.results.push({ invitation, result }));
    client.onGroupChange((change) => p.changes.push(change));
    client.onMessage((m) => p.messages.push(m));
    return client;
  }

  async function person(label: string, { online = true } = {}): Promise<Person> {
    const p = { label, identity: generateIdentity(), invitations: [], results: [], changes: [], messages: [] } as unknown as Person;
    p.client = clientOf(p);
    if (online) await p.client.connect();
    return p;
  }
  /** Reconnects a person who went away, with a fresh client on the same books. */
  async function comeBack(p: Person) {
    p.client = clientOf(p);
    await p.client.connect();
  }

  function meet(a: Person, b: Person) {
    server.store.addContact(a.identity.deviceId, b.identity.deviceId);
    void deviceOf(a.identity).contacts.put({ deviceId: b.identity.deviceId, initials: b.label as never, label: b.label });
    void deviceOf(b.identity).contacts.put({ deviceId: a.identity.deviceId, initials: a.label as never, label: a.label });
  }
  const ids = (...people: Person[]): DeviceId[] => people.map((p) => p.identity.deviceId);
  const clique = async (...labels: string[]) => {
    const people = await Promise.all(labels.map((l) => person(l)));
    for (const [i, a] of people.entries()) for (const b of people.slice(i + 1)) meet(a, b);
    return people;
  };
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 250));
  const kinds = (p: Person) => p.changes.map((c) => `${c.kind}${c.member ? ` ${c.member.name}` : ''}`).sort();
  const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);

  /** A group of AZ, BB and CD, created, for each. */
  async function created() {
    const [alice, bob, carol] = (await clique('AZ', 'BB', 'CD')) as [Person, Person, Person];
    await alice.client.createGroup(ids(bob, carol));
    await expect.poll(() => bob.invitations.length + carol.invitations.length).toBe(2);
    await bob.client.join(alice.identity.deviceId, bob.invitations[0]!.groupId);
    await carol.client.join(alice.identity.deviceId, carol.invitations[0]!.groupId);
    await expect.poll(() => [alice, bob, carol].every((p) => p.client.establishedGroups().then((g) => g.length === 1))).toBe(true);
    await expect.poll(async () => (await bob.client.establishedGroups()).length + (await carol.client.establishedGroups()).length).toBe(2);
    return { alice, bob, carol, id: bob.invitations[0]!.groupId };
  }
  const refOf = async (p: Person) => (await p.client.establishedGroups())[0]!.ref;

  /** What a dishonest creator does: invites with a list of its own, to each. */
  async function rawSend(from: Person, to: Person, payload: Payload) {
    const socket = new WebSocket(`${server.url}/?auth=${createAuthToken(from.identity, Math.floor(Date.now() / 1000))}`);
    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    const answered = new Promise<void>((resolve) => {
      socket.onmessage = (event) => String(event.data).includes('"sent"') && resolve();
    });
    socket.send(JSON.stringify({ action: 'send', to: to.identity.deviceId, ciphertext: encryptFor(from.identity, to.identity.deviceId, payload) }));
    await answered;
    socket.close();
  }

  beforeEach(async () => {
    devices.clear();
    server = await startLocalServer();
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await server.close();
  });

  describe('the check at creation: is it one group?', () => {
    it('members who were all given one list each find the others have it too — once, and nothing is kept waiting', async () => {
      const { alice, bob, carol } = await created();
      await expect.poll(() => [alice, bob, carol].map((p) => p.changes.filter((c) => c.kind === 'verified').length)).toEqual([2, 2, 2]);
      expect(kinds(bob)).toEqual(['verified AZ', 'verified CD']);
      expect([alice, bob, carol].flatMap((p) => p.changes.filter((c) => c.kind === 'mismatch'))).toEqual([]);
      await expect.poll(() => [alice, bob, carol].flatMap(waitingFor)).toEqual([]);
      expect(await bob.client.establishedGroups()).toHaveLength(1);
    });

    it('a creator who gives two members different lists is found out by them, and both leave', async () => {
      const [alice, bob, carol, dee] = (await clique('AZ', 'BB', 'CD', 'DD')) as [Person, Person, Person, Person];
      const id = 'AAAAAAAAAAAAAAAAAAAAAA';
      const tag = (p: Person) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId);
      const forBob = [alice, bob, carol, dee].map(tag);
      const forCarol = [alice, bob, carol].map(tag); // the same people, but DD is not in this one
      await rawSend(alice, bob, { v: 1, type: 'group_invite', id, members: forBob });
      await rawSend(alice, carol, { v: 1, type: 'group_invite', id, members: forCarol });
      await expect.poll(() => bob.invitations.length + carol.invitations.length).toBe(2);
      await bob.client.join(alice.identity.deviceId, id);
      await carol.client.join(alice.identity.deviceId, id);

      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: forBob });
      await rawSend(alice, carol, { v: 1, type: 'group_result', id, result: 'created', members: forCarol });

      await expect.poll(() => [bob, carol].map((p) => p.changes.filter((c) => c.kind === 'mismatch').length)).toEqual([1, 1]);
      expect(await bob.client.establishedGroups()).toEqual([]);
      expect(await carol.client.establishedGroups()).toEqual([]);
      expect(bob.changes.find((c) => c.kind === 'mismatch')?.member?.name).toBe('CD');
    });

    it('a member that is in someone’s list but does not have them in its own is told so, and leaves', async () => {
      const [alice, bob, carol, dee] = (await clique('AZ', 'BB', 'CD', 'DD')) as [Person, Person, Person, Person];
      const id = 'BBBBBBBBBBBBBBBBBBBBBB';
      const tag = (p: Person) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId);
      const forBob = [alice, bob, dee].map(tag); // Bob is not told that Carol is in it
      const forCarol = [alice, bob, carol].map(tag); // Carol thinks Bob is
      await rawSend(alice, bob, { v: 1, type: 'group_invite', id, members: forBob });
      await rawSend(alice, carol, { v: 1, type: 'group_invite', id, members: forCarol });
      await expect.poll(() => bob.invitations.length + carol.invitations.length).toBe(2);
      await bob.client.join(alice.identity.deviceId, id);
      await carol.client.join(alice.identity.deviceId, id);
      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: forBob });
      await rawSend(alice, carol, { v: 1, type: 'group_result', id, result: 'created', members: forCarol });

      // Bob, who never listed Carol, answers her with his own; Carol sees they differ.
      await expect.poll(() => carol.changes.some((c) => c.kind === 'mismatch')).toBe(true);
      expect(await carol.client.establishedGroups()).toEqual([]);
      // Bob was not wronged by her: his group is what he was told.
      expect(await bob.client.establishedGroups()).toHaveLength(1);
      expect(bob.changes.some((c) => c.kind === 'mismatch')).toBe(false);
    });

    it('a member that only joined is checked too, before it is told the group is created', async () => {
      // Someone who joined a group whose creator has not yet told them it is created.
      const [x, y, z] = (await clique('EF', 'GH', 'IJ')) as [Person, Person, Person];
      await x.client.createGroup(ids(y, z));
      await expect.poll(() => y.invitations.length + z.invitations.length).toBe(2);
      await y.client.join(x.identity.deviceId, y.invitations[0]!.groupId);
      const gid = y.invitations[0]!.groupId;
      const ref = groupRef(x.identity.deviceId, gid);
      const tags = [x, y, z].map((p) => groupMemberTag(x.identity.deviceId, gid, p.identity.deviceId));

      await rawSend(z, y, { v: 1, type: 'group_confirm', group: ref, fingerprint: groupFingerprint(x.identity.deviceId, gid, tags) });
      await expect.poll(() => y.changes.filter((c) => c.kind === 'verified').length).toBe(1);

      await rawSend(z, y, { v: 1, type: 'group_confirm', group: ref, fingerprint: groupFingerprint(x.identity.deviceId, gid, tags.slice(1)) });
      await expect.poll(() => y.changes.filter((c) => c.kind === 'mismatch').length).toBe(1);
      expect((await y.client.invitations())[0]!.state).toBe('cancelled');
    });

    it('nothing is believed of a group this device is not in, or a sender it does not list, to break it', async () => {
      const { bob, carol, alice } = await created();
      const outsider = await person('ZZ');
      meet(outsider, bob);
      await expect.poll(async () => (await bob.client.establishedGroups()).length).toBe(1);
      const ref = await refOf(bob);
      await quiet();

      // Someone Bob does not have in the group claims another fingerprint: Bob answers with his own, nothing else.
      await rawSend(outsider, bob, { v: 1, type: 'group_confirm', group: ref, fingerprint: 'A'.repeat(43) });
      // A group Bob is not in.
      await rawSend(carol, bob, { v: 1, type: 'group_confirm', group: 'B'.repeat(43), fingerprint: 'A'.repeat(43) });
      await quiet();

      expect(await bob.client.establishedGroups()).toHaveLength(1);
      expect(bob.changes.some((c) => c.kind === 'mismatch')).toBe(false);
      void alice;
    });

    it('is sent again at the next connection if a member could not be told', async () => {
      const [alice, bob, carol] = (await clique('AZ', 'BB', 'CD')) as [Person, Person, Person];
      await alice.client.createGroup(ids(bob, carol));
      await expect.poll(() => bob.invitations.length + carol.invitations.length).toBe(2);
      await bob.client.join(alice.identity.deviceId, bob.invitations[0]!.groupId);
      await carol.client.join(alice.identity.deviceId, carol.invitations[0]!.groupId);
      await expect.poll(async () => (await bob.client.establishedGroups()).length).toBe(1);
      await bob.client.close();
      await quiet();
      // Alice is settled; Bob is away: his result waits for him, and Carol's check of him waits.
      await comeBack(bob);
      await bob.client.settleGroups();
      await expect.poll(() => bob.changes.filter((c) => c.kind === 'verified').length).toBe(2);
    });
  });

  describe('a message says it was said in a group — a label, not a permission', () => {
    it('goes to each member on its own, naming the group as the receiver calls it', async () => {
      const { alice, bob, carol } = await created();
      const receipt = await alice.client.sendToGroup(await refOf(alice), 'hello all');

      expect(receipt.sent.map((s) => s.to.name).sort()).toEqual(['BB', 'CD']);
      expect(receipt.failed).toEqual([]);
      await expect.poll(() => bob.messages.length + carol.messages.length).toBe(2);
      expect(bob.messages[0]).toMatchObject({ name: 'AZ', text: 'hello all', group: { ref: await refOf(bob), name: 'AZ - BB - CD' } });
      // each copy is its own message, with its own id
      expect(bob.messages[0]!.id).not.toBe(carol.messages[0]!.id);
    });

    it('is still delivered, with no group name, when the receiver left the group before it arrived', async () => {
      const { alice, bob } = await created();
      const ref = await refOf(bob);
      // Bob leaves while away, so nobody hears of it yet (D28: a notice not sent is not sent later).
      await bob.client.close();
      await quiet();
      await bob.client.leaveGroup(ref);
      await comeBack(bob);

      await alice.client.sendToGroup(await refOf(alice), 'are you there?');

      await expect.poll(() => bob.messages.length).toBe(1);
      expect(bob.messages[0]).toMatchObject({ text: 'are you there?', group: { ref } });
      expect(bob.messages[0]!.group!.name).toBeUndefined();
    });

    it('waits for a member who is away, and arrives although the group was deleted meanwhile', async () => {
      const { alice, bob, carol } = await created();
      const ref = await refOf(alice);
      await carol.client.close();
      await quiet();

      await alice.client.sendToGroup(ref, 'while you were out');
      await alice.client.deleteGroup(ref);
      expect(await alice.client.establishedGroups()).toEqual([]);
      await comeBack(carol);

      await expect.poll(() => carol.messages.length).toBe(1);
      expect(carol.messages[0]).toMatchObject({ text: 'while you were out', group: { ref } });
      await expect.poll(async () => (await carol.client.establishedGroups()).length).toBe(0);
      void bob;
    });

    it('a message that claims a group the sender is not in is shown as any message, with no name', async () => {
      const { alice, bob, carol } = await created();
      const outsider = await person('ZZ');
      meet(outsider, bob);
      const ref = await refOf(bob);
      void alice; void carol;

      await rawSend(outsider, bob, { v: 1, text: 'hi', group: ref });

      await expect.poll(() => bob.messages.length).toBe(1);
      expect(bob.messages[0]).toMatchObject({ text: 'hi', group: { ref } });
      expect(bob.messages[0]!.group!.name).toBeUndefined();
    });

    it('a plain message has no group', async () => {
      const { alice, bob } = await created();
      await alice.client.send(bob.identity.deviceId, 'just you');
      await expect.poll(() => bob.messages.length).toBe(1);
      expect(bob.messages[0]!.group).toBeUndefined();
    });

    it('refuses a group this device is not in, and says which member it could not reach', async () => {
      const { alice, bob, carol } = await created();
      await expect(alice.client.sendToGroup('C'.repeat(43), 'x')).rejects.toBeInstanceOf(GroupRefused);
      // The backend no longer has Carol as Alice's contact: she alone is missed.
      server.store.removeContact(alice.identity.deviceId, carol.identity.deviceId);
      const receipt = await alice.client.sendToGroup(await refOf(alice), 'x');
      expect(receipt.sent.map((s) => s.to.name)).toEqual(['BB']);
      expect(receipt.failed).toEqual([{ to: expect.objectContaining({ name: 'CD' }), reason: 'not_a_contact' }]);
      void bob;
    });
  });

  describe('a nickname for a group, on this device only', () => {
    it('names the group here, and nowhere else — nothing is sent', async () => {
      const { alice, bob, carol } = await created();
      await expect.poll(() => [alice, bob, carol].flatMap(waitingFor)).toEqual([]);
      const before = server.store.messages.size;

      const view = await bob.client.setGroupNickname(await refOf(bob), 'Climbing');

      expect(view).toMatchObject({ name: 'Climbing', nickname: 'Climbing', membersName: 'AZ - BB - CD' });
      expect((await bob.client.establishedGroups())[0]!.name).toBe('Climbing');
      expect((await alice.client.establishedGroups())[0]!.name).toBe('AZ - BB - CD');
      await quiet();
      expect(server.store.messages.size).toBe(before);
      // and it is how a message in it reads to Bob
      await alice.client.sendToGroup(await refOf(alice), 'hey');
      await expect.poll(() => bob.messages.length).toBe(1);
      expect(bob.messages[0]!.group!.name).toBe('Climbing');
    });

    it('can be taken away, and is refused when blank, too long, or what another group here is called', async () => {
      const { bob } = await created();
      const ref = await refOf(bob);
      await bob.client.setGroupNickname(ref, '  Climbing  ');
      expect((await bob.client.establishedGroups())[0]!.nickname).toBe('Climbing');
      await bob.client.setGroupNickname(ref, undefined);
      expect((await bob.client.establishedGroups())[0]).toMatchObject({ name: 'AZ - BB - CD' });
      expect((await bob.client.establishedGroups())[0]!.nickname).toBeUndefined();
      await expect(bob.client.setGroupNickname(ref, '   ')).rejects.toBeInstanceOf(GroupNicknameRefused);
      await expect(bob.client.setGroupNickname(ref, 'x'.repeat(49))).rejects.toBeInstanceOf(GroupNicknameRefused);
      await expect(bob.client.setGroupNickname(ref, 'a\nb')).rejects.toBeInstanceOf(GroupNicknameRefused);
      await expect(bob.client.setGroupNickname('D'.repeat(43), 'Zed')).rejects.toBeInstanceOf(GroupRefused);
    });
  });

  describe('leaving, and deleting', () => {
    it('says who made the group: only its creator’s own view says so, and can delete', async () => {
      const { alice, bob } = await created();
      expect((await alice.client.establishedGroups())[0]!.madeByMe).toBe(true);
      expect((await bob.client.establishedGroups())[0]!.madeByMe).toBe(false);
      expect((await bob.client.establishedGroups())[0]!.creator?.name).toBe('AZ');
    });

    it('says, before a contact is removed, which groups it would leave and which it made', async () => {
      const { alice, bob, carol } = await created();
      expect((await bob.client.previewRemoval(carol.identity.deviceId)).left.map((g) => g.name)).toEqual(['AZ - BB - CD']);
      expect((await alice.client.previewRemoval(carol.identity.deviceId)).removed.map((g) => g.name)).toEqual(['AZ - BB - CD']);
      // only a preview: nothing changed
      expect(await bob.client.establishedGroups()).toHaveLength(1);
      expect(await bob.client.previewRemoval(generateIdentity().deviceId)).toEqual({ left: [], removed: [] });
    });

    it('a member leaves: it is out of its book, and the others drop it', async () => {
      const { alice, bob, carol } = await created();
      await bob.client.leaveGroup(await refOf(bob));

      expect(await bob.client.establishedGroups()).toEqual([]);
      await expect.poll(() => kinds(alice).includes('left BB')).toBe(true);
      await expect.poll(() => kinds(carol).includes('left BB')).toBe(true);
      const view = (await carol.client.establishedGroups())[0]!;
      expect(view.members.map((m) => m.name)).toEqual(['AZ']);
      expect(await carol.client.establishedGroups()).toHaveLength(1); // two people still: a group
    });

    it('the creator deletes: everyone is out of it, and a message still on its way is not lost', async () => {
      const { alice, bob, carol } = await created();
      await alice.client.deleteGroup(await refOf(alice));

      await expect.poll(async () => (await bob.client.establishedGroups()).length + (await carol.client.establishedGroups()).length).toBe(0);
      expect(bob.changes.some((c) => c.kind === 'deleted')).toBe(true);
      expect(await alice.client.establishedGroups()).toEqual([]);
    });

    it('a creator who deleted or left the group does not get it back the next time it settles', async () => {
      const { alice, bob } = await created();
      await alice.client.deleteGroup(await refOf(alice));
      await alice.client.settleGroups();
      await alice.client.close();
      await comeBack(alice);
      await alice.client.settleGroups();
      expect(await alice.client.establishedGroups()).toEqual([]);
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'created' }); // the proposal is still a record of it
      void bob;
    });

    it('only its creator can delete it for everyone; anyone else can leave', async () => {
      const { bob } = await created();
      await expect(bob.client.deleteGroup(await refOf(bob))).rejects.toBeInstanceOf(GroupRefused);
      expect(await bob.client.establishedGroups()).toHaveLength(1);
    });

    it('a delete from a member who is not the creator is not believed', async () => {
      const { bob, carol, id, alice } = await created();
      await rawSend(carol, bob, { v: 1, type: 'group_exit', id, deleted: true });
      await quiet();
      expect(await bob.client.establishedGroups()).toHaveLength(1);
      void alice;
    });

    it('a group is either deleted or a member taken out, not both', async () => {
      const { PayloadSchema } = await import('tc-protocol');
      expect(PayloadSchema.safeParse({ v: 1, type: 'group_exit', id: 'A'.repeat(22), deleted: true, member: 'A'.repeat(43) }).success).toBe(false);
      expect(PayloadSchema.safeParse({ v: 1, type: 'group_exit', id: 'A'.repeat(22), deleted: true }).success).toBe(true);
    });
  });
});
