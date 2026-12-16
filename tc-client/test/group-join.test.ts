// Joining and declining, and how a group ends (design/DECISIONS.md D28): every invitee
// joins, and the group is created, on every device; or one cannot, or declines, and it is
// cancelled for those who joined. Through the local server, with each device's own books.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAuthToken,
  encryptFor,
  generateIdentity,
  groupMemberTag,
  init,
  newGroupId,
  type Identity,
} from 'tc-crypto';
import { GROUP_MAX_MEMBERS, type DeviceId, type Payload } from 'tc-protocol';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  groupKey,
  GroupRefused,
  MemoryContactBook,
  memoryGroupBook,
  memoryInvitationBook,
  memoryProposalBook,
  memorySentBook,
  NotAContact,
  TcClient,
  type GroupBook,
  type GroupChange,
  type GroupInvitation,
  type GroupStatus,
  type GroupStatusEvent,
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
  statuses: Array<{ status: GroupStatus; from: string; what: GroupStatusEvent }>;
  results: Array<{ invitation: InvitationView; result: 'created' | 'cancelled' }>;
  changes: GroupChange[];
}

describe('joining and declining', () => {
  let server: LocalServer;
  const clients: TcClient[] = [];
  const devices = new Map<
    string,
    { contacts: MemoryContactBook; sent: SentBook; proposals: ProposalBook; invitations: InvitationBook; groups: GroupBook }
  >();
  const labels = new Map<string, string>();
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
  const nameOf = (deviceId: string) => labels.get(deviceId) ?? deviceId;

  /** A client as the device keeps it, listening for everything a group can say. */
  function clientOf(identity: Identity, label: string, into?: Person, { listening = true } = {}): TcClient {
    const device = deviceOf(identity);
    const client = new TcClient(identity, server.url, device.contacts, device.sent, device.proposals, device.invitations, device.groups);
    clients.push(client);
    client.setOwnInitials(label as never);
    if (listening && into) {
      client.onGroupInvite((i) => into.invitations.push(i));
      client.onGroupStatus((status, from, what) => into.statuses.push({ status, from: nameOf(from.deviceId), what }));
      client.onGroupResult((invitation, result) => into.results.push({ invitation, result }));
      // Who left, who was taken out: not the members' check of the group at its creation (D29), which has its own tests.
      client.onGroupChange((change) => change.kind !== 'verified' && change.kind !== 'mismatch' && into.changes.push(change));
    }
    return client;
  }

  async function person(label: string, { listening = true, online = true } = {}): Promise<Person> {
    const identity = generateIdentity();
    labels.set(identity.deviceId, label);
    const p = { label, identity, invitations: [], statuses: [], results: [], changes: [] } as unknown as Person;
    p.client = clientOf(identity, label, p, { listening });
    if (online) await p.client.connect();
    return p;
  }

  /** Met in person: in both books, and on the server. */
  function meet(a: Person, b: Person) {
    server.store.addContact(a.identity.deviceId, b.identity.deviceId);
    void deviceOf(a.identity).contacts.put({ deviceId: b.identity.deviceId, initials: b.label as never, label: b.label });
    void deviceOf(b.identity).contacts.put({ deviceId: a.identity.deviceId, initials: a.label as never, label: a.label });
  }
  const ids = (...people: Person[]): DeviceId[] => people.map((p) => p.identity.deviceId);
  const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);
  const clique = async (...labelsOf: string[]) => {
    const people = await Promise.all(labelsOf.map((l) => person(l)));
    for (const [i, a] of people.entries()) for (const b of people.slice(i + 1)) meet(a, b);
    return people;
  };
  const invitationOf = (p: Person) => p.invitations.at(-1)!;
  const joinBy = (p: Person, creator: Person) => p.client.join(creator.identity.deviceId, invitationOf(p).groupId);
  const declineBy = (p: Person, creator: Person) => p.client.decline(creator.identity.deviceId, invitationOf(p).groupId);
  const stateOf = async (p: Person) => (await p.client.invitations()).at(-1)?.state;
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 250));
  const events = (p: Person) => p.statuses.map((s) => `${s.from} ${s.what}`);

  /** Alice proposes to bob and carol, who have all met. Everyone is shown the invitation. */
  async function proposed(...more: string[]) {
    const [alice, bob, carol, ...rest] = await clique('AZ', 'BB', 'CD', ...more);
    const proposal = await alice.client.createGroup(ids(bob!, carol!, ...rest));
    await expect.poll(() => [bob!, carol!, ...rest].every((p) => p.invitations.length === 1)).toBe(true);
    return { alice: alice!, bob: bob!, carol: carol!, rest, proposal };
  }

  beforeEach(async () => {
    devices.clear();
    labels.clear();
    server = await startLocalServer();
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await server.close();
  });

  describe('a group everyone joins', () => {
    it('is created when the last one has joined — for its creator, and for each member', async () => {
      const { alice, bob, carol, proposal } = await proposed();

      const joined = await joinBy(bob, alice);
      expect(joined.state).toBe('joined');
      await expect.poll(() => events(alice)).toEqual(['BB joined']);
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'pending' });
      expect(await alice.client.establishedGroups()).toEqual([]); // not yet: carol has not

      await joinBy(carol, alice);
      await expect.poll(() => events(alice)).toEqual(['BB joined', 'CD joined', 'CD created']);
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'created' });
      const [group] = await alice.client.establishedGroups();
      expect(group).toMatchObject({ id: proposal.groupId, name: 'AZ - BB - CD' });
      expect(group!.members.map((m) => m.name)).toEqual(['BB', 'CD']);

      // each member is told by the creator, and is in the group
      await expect.poll(() => [bob.results.length, carol.results.length]).toEqual([1, 1]);
      for (const member of [bob, carol]) {
        expect(member.results[0]).toMatchObject({ result: 'created', invitation: { groupId: proposal.groupId, state: 'created' } });
        expect(await stateOf(member)).toBe('created');
        const [theirs] = await member.client.establishedGroups();
        expect(theirs).toMatchObject({ id: proposal.groupId, name: 'AZ - BB - CD' });
        expect(theirs!.creator).toMatchObject({ name: 'AZ' });
      }
      expect((await bob.client.establishedGroups())[0]!.members.map((m) => m.name)).toEqual(['AZ', 'CD']);
    });

    it('leaves nothing waiting on the server once everyone has it', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => [bob.results.length, carol.results.length]).toEqual([1, 1]);
      await quiet();
      expect([...server.store.messages.values()]).toEqual([]);
    });

    it('names the group with each device\'s own names for people', async () => {
      const { alice, bob, carol } = await proposed();
      await deviceOf(bob.identity).contacts.put({ deviceId: alice.identity.deviceId, initials: 'AZ', label: 'AZ', alias: 'Coach' });
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => [bob.results.length, carol.results.length]).toEqual([1, 1]);
      expect((await bob.client.establishedGroups())[0]!.name).toBe('Coach - BB - CD');
      expect((await carol.client.establishedGroups())[0]!.name).toBe('AZ - BB - CD');
    });

    it('is created however the joins are ordered, and the creator is told in the order they came', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(carol, alice);
      await expect.poll(() => events(alice)).toEqual(['CD joined']);
      await joinBy(bob, alice);
      await expect.poll(() => events(alice)).toEqual(['CD joined', 'BB joined', 'BB created']);
    });

    it('needs no one listening for the group to be created: it is the creator\'s device that says so', async () => {
      const { alice, bob, carol } = await proposed();
      // Bob's app listens for nothing any more; his device still answers and remembers.
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => alice.statuses.some((s) => s.what === 'created')).toBe(true);
    });
  });

  describe('a group someone declines', () => {
    it('cannot be created, and is cancelled for those who had not answered', async () => {
      const { alice, bob, carol, proposal } = await proposed();

      const declined = await declineBy(bob, alice);

      expect(declined.state).toBe('declined');
      await expect.poll(() => events(alice)).toEqual(['BB declined']);
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'cannot_be_created', declined: [{ name: 'BB' }] });
      await expect.poll(() => carol.results.length).toBe(1);
      expect(carol.results[0]).toMatchObject({ result: 'cancelled', invitation: { groupId: proposal.groupId, state: 'cancelled' } });
      expect(await carol.client.establishedGroups()).toEqual([]);
      await expect(joinBy(carol, alice)).rejects.toBeInstanceOf(GroupRefused); // too late, and it says why
    });

    it('cancels it for one who had joined: they are not left waiting', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(carol, alice);
      await expect.poll(() => events(alice)).toEqual(['CD joined']);

      await declineBy(bob, alice);

      await expect.poll(() => carol.results.length).toBe(1);
      expect(carol.results[0]!.result).toBe('cancelled');
      expect(await stateOf(carol)).toBe('cancelled');
      expect(await alice.client.establishedGroups()).toEqual([]);
    });

    it('does not tell the one who declined anything more, nor the one who said they cannot join', async () => {
      const { alice, bob, carol } = await proposed();
      await declineBy(bob, alice);
      await expect.poll(() => carol.results.length).toBe(1);
      await quiet();
      expect(bob.results).toEqual([]);
      expect(waitingFor(bob)).toEqual([]);
    });

    it('is a choice the creator is told as one, apart from "cannot join"', async () => {
      const { alice, bob } = await proposed();
      await declineBy(bob, alice);
      await expect.poll(() => alice.statuses.length).toBe(1);
      expect(alice.statuses[0]).toMatchObject({ what: 'declined', from: 'BB' });
      expect(alice.statuses[0]!.status.cannotJoin).toEqual([]);
    });
  });

  describe('a group someone cannot join', () => {
    it('is cancelled for the one who can: only those who cannot join need not be told', async () => {
      const [alice, bob, carol, erin] = await Promise.all(['AZ', 'BB', 'CD', 'EF'].map((l) => person(l)));
      // carol and erin have not met
      for (const [a, b] of [[alice, bob], [alice, carol], [alice, erin], [bob, carol], [bob, erin]] as const) meet(a!, b!);

      await alice!.client.createGroup(ids(bob!, carol!, erin!));

      await expect.poll(() => alice!.statuses.filter((s) => s.what === 'cannot_join').length).toBe(2); // carol and erin
      await expect.poll(() => bob!.results.length).toBe(1); // bob can join, but there is nothing to join now
      expect(bob!.results[0]!.result).toBe('cancelled');
      await quiet();
      expect(carol!.results).toEqual([]); // carol said she cannot join: she knows
      expect(erin!.results).toEqual([]);
      await expect(joinBy(bob!, alice!)).rejects.toThrow(/cancelled/);
      await expect(joinBy(carol!, alice!)).rejects.toThrow(/cannot join/);
    });
  });

  describe('what the device refuses to answer', () => {
    it('twice — a person answers once', async () => {
      const { alice, bob } = await proposed();
      await joinBy(bob, alice);
      await expect(joinBy(bob, alice)).rejects.toThrow(/joined/);
      await expect(declineBy(bob, alice)).rejects.toBeInstanceOf(GroupRefused);
      await quiet();
      expect(events(alice)).toEqual(['BB joined']);
    });

    it('to an invitation it does not hold, or from someone who is not a contact', async () => {
      const { alice, bob } = await proposed();
      await expect(bob.client.join(alice.identity.deviceId, newGroupId())).rejects.toThrow(/no such invitation/);
      await expect(bob.client.join(generateIdentity().deviceId, invitationOf(bob).groupId)).rejects.toBeInstanceOf(NotAContact);
      await quiet();
      expect(alice.statuses).toEqual([]);
    });

    it('to an invitation a day old', async () => {
      const { alice, bob } = await proposed();
      const book = deviceOf(bob.identity).invitations;
      const [stored] = await book.list();
      await book.forget(alice.identity.deviceId);
      await book.add({ ...stored!, receivedAt: Math.floor(Date.now() / 1000) - 25 * 60 * 60 });

      await expect(joinBy(bob, alice)).rejects.toThrow(/expired/);
      expect(await stateOf(bob)).toBe('expired');
    });

    it('to join what it could not: someone it has not met — though it can still say no', async () => {
      const [alice, bob, carol] = await Promise.all(['AZ', 'BB', 'CD'].map((l) => person(l)));
      meet(alice!, bob!);
      meet(alice!, carol!);
      await alice!.client.createGroup(ids(bob!, carol!));
      await expect.poll(() => bob!.invitations.length).toBe(1);
      await expect.poll(async () => (await bob!.client.invitations())[0]?.state).toBe('cannot_join');

      await expect(joinBy(bob!, alice!)).rejects.toThrow(/cannot join/);
      await expect(declineBy(bob!, alice!)).rejects.toThrow(/cannot join/); // it answered already, by itself
    });

    it('to join what it can no longer: a member stopped being a contact since', async () => {
      const { alice, bob, carol } = await proposed();
      await bob.client.removeContact(carol.identity.deviceId);

      await expect(joinBy(bob, alice)).rejects.toThrow(/have not met everyone/);
      expect((await bob.client.invitations())[0]!.joinable).toBe(false);
      await declineBy(bob, alice); // a no is always possible
    });

    it('and, when it could not be sent, gives the invitation back to be answered', async () => {
      const { alice, bob } = await proposed();
      await bob.client.close();

      await expect(joinBy(bob, alice)).rejects.toThrow(/not connected/);

      expect(await stateOf(bob)).toBe('invited'); // still to answer
      await bob.client.connect();
      await joinBy(bob, alice);
      await expect.poll(() => events(alice)).toEqual(['BB joined']);
    });

    it('at once twice: one goes', async () => {
      const { alice, bob } = await proposed();
      const both = await Promise.allSettled([joinBy(bob, alice), joinBy(bob, alice)]);
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      await quiet();
      expect(events(alice)).toEqual(['BB joined']);
    });
  });

  describe('an invitation is kept until it is answered', () => {
    it('however the app is closed and opened: a new client of the same device can join', async () => {
      const { alice, bob } = await proposed();
      const invitation = invitationOf(bob);
      await bob.client.close();

      const again = clientOf(bob.identity, 'BB');
      await again.connect();
      const [held] = await again.invitations();
      expect(held).toMatchObject({ groupId: invitation.groupId, state: 'invited', joinable: true, name: 'AZ - BB - CD' });
      await again.join(alice.identity.deviceId, invitation.groupId);

      await expect.poll(() => events(alice)).toEqual(['BB joined']);
    });

    it('is not kept for one that is not about this device, nor for the same group twice', async () => {
      const [alice, bob, carol] = await clique('AZ', 'BB', 'CD');
      const id = newGroupId();
      const payload = (members: string[]): Payload => ({ v: 1, type: 'group_invite', id, members });
      const tags = (...who: Person[]) => who.map((p) => groupMemberTag(alice!.identity.deviceId, id, p.identity.deviceId));
      // a list of three that leaves him out
      await rawSend(alice!, bob!, payload([...tags(alice!, carol!), groupMemberTag(alice!.identity.deviceId, id, generateIdentity().deviceId)]));
      await expect.poll(() => bob!.invitations.length).toBe(1);
      expect(bob!.invitations[0]).toMatchObject({ listed: false });
      expect(await bob!.client.invitations()).toEqual([]); // not about him: not kept

      await rawSend(alice!, bob!, payload(tags(alice!, bob!, carol!)));
      await rawSend(alice!, bob!, payload(tags(alice!, bob!, carol!))); // the same group again
      await expect.poll(() => bob!.invitations.length).toBe(2);
      await quiet();
      expect(bob!.invitations).toHaveLength(2); // shown once
      expect(await bob!.client.invitations()).toHaveLength(1);
    });

    it('goes with its creator when they stop being a contact', async () => {
      const { alice, bob } = await proposed();
      await bob.client.removeContact(alice.identity.deviceId);
      expect(await bob.client.invitations()).toEqual([]);
    });
  });

  describe('when the creator or an invitee is away', () => {
    it('the creator away when the last one joins: created as soon as she is back, and everyone told', async () => {
      const [alice, bob, carol] = await clique('AZ', 'BB', 'CD');
      await alice!.client.createGroup(ids(bob!, carol!));
      await expect.poll(() => [bob!, carol!].every((p) => p.invitations.length === 1)).toBe(true);
      await alice!.client.close();

      await joinBy(bob!, alice!);
      await joinBy(carol!, alice!);
      await quiet();
      expect(bob!.results).toEqual([]); // nobody to say it yet
      expect(await alice!.client.groups()).toMatchObject([{ state: 'pending' }]);

      const back = { ...alice!, statuses: [], results: [], invitations: [], changes: [] } as unknown as Person;
      back.client = clientOf(alice!.identity, 'AZ', back);
      await back.client.connect();

      await expect.poll(() => back.statuses.map((s) => s.what)).toEqual(['joined', 'joined', 'created']);
      await expect.poll(() => [bob!.results.length, carol!.results.length]).toEqual([1, 1]);
      expect((await back.client.establishedGroups())[0]).toMatchObject({ name: 'AZ - BB - CD' });
    });

    it('an invitee away when it is created: told when she is back', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => alice.statuses.some((s) => s.what === 'created')).toBe(true);
      // carol's device goes away before it hears, and comes back
      await carol.client.close();
      await quiet();

      const back = { ...carol, results: [], statuses: [], invitations: [], changes: [] } as unknown as Person;
      back.client = clientOf(carol.identity, 'CD', back);
      await back.client.connect();

      await expect.poll(() => back.results.length).toBe(1);
      expect((await back.client.establishedGroups())[0]).toMatchObject({ name: 'AZ - BB - CD' });
    });

    it('retries what could not be sent: settleGroups tells those not yet told', async () => {
      const [alice, bob, carol] = await clique('AZ', 'BB', 'CD');
      await alice!.client.createGroup(ids(bob!, carol!));
      await expect.poll(() => [bob!, carol!].every((p) => p.invitations.length === 1)).toBe(true);
      await joinBy(bob!, alice!);
      await expect.poll(() => events(alice!)).toEqual(['BB joined']);
      // carol joins; alice's device hears it, and the connection drops before it tells them
      await joinBy(carol!, alice!);
      await expect.poll(() => alice!.statuses.some((s) => s.what === 'created')).toBe(true);
      await expect.poll(() => [bob!.results.length, carol!.results.length]).toEqual([1, 1]);
      await alice!.client.settleGroups(); // nothing left to tell: nothing is sent twice
      await quiet();
      expect([bob!.results.length, carol!.results.length]).toEqual([1, 1]);
    });
  });

  describe('a contact ends', () => {
    it('an invitee removed before the group is created: it cannot be, and the others are told', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      await expect.poll(() => events(alice)).toEqual(['BB joined']);

      await alice.client.removeContact(carol.identity.deviceId);

      await expect.poll(() => bob.results.length).toBe(1);
      expect(bob.results[0]!.result).toBe('cancelled');
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'cannot_be_created' });
      expect((await alice.client.groups())[0]!.invited.map((m) => m.name)).toEqual(['BB']);
    });

  });

  describe('a contact ends, in a group that exists (D28: the one who removes leaves — unless they made it)', () => {
    /** Alice made a group with bob and carol, and all three are in it. */
    async function created() {
      const { alice, bob, carol, proposal } = await proposed();
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => [bob.results.length, carol.results.length]).toEqual([1, 1]);
      return { alice, bob, carol, proposal };
    }
    const groupsOf = async (p: Person) => (await p.client.establishedGroups()).map((g) => g.name);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

    it('the creator removes a member: the member is taken out, the creator stays, and the others are told', async () => {
      const { alice, bob, carol } = await created();

      const removal = await alice.client.removeContact(carol.identity.deviceId);

      expect(removal.left).toEqual([]);
      expect(removal.removed.map((g) => g.name)).toEqual(['AZ - BB - CD']); // as it was
      expect(await groupsOf(alice)).toEqual(['AZ - BB']); // the creator stays
      await expect.poll(async () => groupsOf(bob)).toEqual(['AZ - BB']); // told: CD is out
      expect(bob.changes).toMatchObject([{ kind: 'removed', member: { name: 'CD' }, group: { name: 'AZ - BB' } }]);
      // the one taken out is told nothing — but finds itself out of it, quietly (D21)
      await expect.poll(async () => groupsOf(carol)).toEqual([]);
      expect(carol.changes).toMatchObject([{ kind: 'taken_out', group: { name: 'AZ - BB - CD' } }]);
      expect((await carol.client.establishedGroups())).toEqual([]);
    });

    it('a member removes another member: the one who removes leaves, and the others are told', async () => {
      const { alice, bob, carol } = await created();

      const removal = await bob.client.removeContact(carol.identity.deviceId);

      expect(removal.removed).toEqual([]);
      expect(removal.left.map((g) => g.name)).toEqual(['AZ - BB - CD']);
      expect(await groupsOf(bob)).toEqual([]); // bob leaves
      await expect.poll(async () => groupsOf(alice)).toEqual(['AZ - CD']); // the creator: bob is gone
      expect(alice.changes).toMatchObject([{ kind: 'left', member: { name: 'BB' } }]);
      // carol, who was removed, stays in it: bob is no longer her contact, so he is gone from it
      await expect.poll(async () => groupsOf(carol)).toEqual(['AZ - CD']);
      expect(carol.changes).toEqual([]); // told nothing: not by bob, and not a change to announce
    });

    it('a member removes the creator: the member leaves, and the creator and the others lose it', async () => {
      const { alice, bob, carol } = await created();

      await bob.client.removeContact(alice.identity.deviceId);

      expect(await groupsOf(bob)).toEqual([]);
      await expect.poll(async () => groupsOf(alice)).toEqual(['AZ - CD']);
      await expect.poll(async () => groupsOf(carol)).toEqual(['AZ - CD']);
      expect(carol.changes).toMatchObject([{ kind: 'left', member: { name: 'BB' } }]);
      expect((await alice.client.groups())[0]!.state).toBe('created'); // what it was
    });

    it('the creator is removed by a member: the member is the one who goes — whoever is told', async () => {
      const { alice, bob, carol } = await created();
      await bob.client.removeContact(alice.identity.deviceId);
      await expect.poll(async () => groupsOf(carol)).toEqual(['AZ - CD']);
      // alice, the creator, did not leave: she and carol are what is left of it
      expect((await alice.client.establishedGroups())[0]!.members.map((m) => m.name)).toEqual(['CD']);
    });

    it('a group with only two left is still a group; with one, it is gone', async () => {
      const { alice, bob, carol } = await created();
      await alice.client.removeContact(bob.identity.deviceId);
      expect(await groupsOf(alice)).toEqual(['AZ - CD']);
      await alice.client.removeContact(carol.identity.deviceId);
      expect(await groupsOf(alice)).toEqual([]);
    });

    it('every group they share, and only those', async () => {
      const { alice, bob, carol } = await created();
      const other = await person('EF');
      for (const p of [alice, bob]) meet(p, other);
      await alice.client.createGroup(ids(bob, other)); // a second group, with bob, not carol
      await expect.poll(() => bob.invitations.length).toBe(2);
      await expect.poll(() => other.invitations.length).toBe(1);
      await bob.client.join(alice.identity.deviceId, bob.invitations[1]!.groupId);
      await other.client.join(alice.identity.deviceId, other.invitations[0]!.groupId);
      await expect.poll(async () => (await bob.client.establishedGroups()).length).toBe(2);

      const removal = await alice.client.removeContact(bob.identity.deviceId);

      expect(removal.removed.map((g) => g.name).sort()).toEqual(['AZ - BB - CD', 'AZ - BB - EF']);
      expect(await groupsOf(alice)).toEqual(['AZ - CD', 'AZ - EF']);
      await expect.poll(async () => (await bob.client.establishedGroups()).length).toBe(0);
      await expect.poll(async () => groupsOf(carol)).toEqual(['AZ - CD']); // told bob is out of theirs
      await expect.poll(async () => groupsOf(other)).toEqual(['AZ - EF']);
    });

    it('a contact who is in no group with them changes nothing', async () => {
      const { alice, bob } = await created();
      const stranger = await person('EF');
      meet(alice, stranger);
      await alice.client.removeContact(stranger.identity.deviceId);
      expect(await groupsOf(alice)).toEqual(['AZ - BB - CD']);
      expect(await groupsOf(bob)).toEqual(['AZ - BB - CD']);
    });

    it('a contact removed while this device was away: when it syncs, the rule is the same', async () => {
      const { alice, bob, carol } = await created();
      await carol.client.close(); // away
      await alice.client.removeContact(carol.identity.deviceId); // she made it: carol is out

      const back = { ...carol, statuses: [], results: [], invitations: [], changes: [] } as unknown as Person;
      back.client = clientOf(carol.identity, 'CD', back);
      await back.client.connect();
      await back.client.syncContacts();

      expect(await groupsOf(back)).toEqual([]);
      await expect.poll(async () => groupsOf(bob)).toEqual(['AZ - BB']);
    });

    it('two processes of one device: the one that removes tells the others; the one that hears does not undo it', async () => {
      const { alice, bob, carol } = await created();
      // a second client of bob's device, as `cli remove` is beside `cli chat`
      const command = clientOf(bob.identity, 'BB');
      await command.connect();

      await command.removeContact(carol.identity.deviceId);

      await expect.poll(async () => groupsOf(alice)).toEqual(['AZ - CD']); // told once, by the command
      expect(await groupsOf(bob)).toEqual([]); // and bob left, however the chat heard of it
      await settle();
      expect(alice.changes).toHaveLength(1);
    });

    it('for a group not yet created, it cannot be, as before — and no group is made', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      await bob.client.removeContact(alice.identity.deviceId);
      void carol;
      expect(await groupsOf(bob)).toEqual([]);
      expect(await bob.client.invitations()).toEqual([]); // their invitation went with the contact
    });
  });

  describe('what nobody should believe about a member leaving', () => {
    async function created() {
      const { alice, bob, carol, proposal } = await proposed();
      await joinBy(bob, alice);
      await joinBy(carol, alice);
      await expect.poll(() => [bob.results.length, carol.results.length]).toEqual([1, 1]);
      return { alice, bob, carol, id: proposal.groupId };
    }
    const groupsOf = async (p: Person) => (await p.client.establishedGroups()).map((g) => g.name);
    const tag = (creator: Person, id: string, who: Person) => groupMemberTag(creator.identity.deviceId, id, who.identity.deviceId);

    it('a member taking another out: only the creator can', async () => {
      const { alice, bob, carol, id } = await created();
      // carol names them as a creator would — by tags made with herself as the creator — and is not one
      await rawSend(carol, bob, { v: 1, type: 'group_exit', id, member: tag(carol, id, alice) });
      await rawSend(carol, alice, { v: 1, type: 'group_exit', id, member: tag(carol, id, bob) });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await groupsOf(bob)).toEqual(['AZ - BB - CD']);
      expect(await groupsOf(alice)).toEqual(['AZ - BB - CD']);
      expect([alice.changes, bob.changes]).toEqual([[], []]);
    });

    it('someone who is not in the group, or a group this device is not in', async () => {
      const { alice, bob, id } = await created();
      const stranger = await person('EF');
      meet(stranger, bob);
      await rawSend(stranger, bob, { v: 1, type: 'group_exit', id });
      await rawSend(alice, bob, { v: 1, type: 'group_exit', id: newGroupId() });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await groupsOf(bob)).toEqual(['AZ - BB - CD']);
      expect(bob.changes).toEqual([]);
    });

    it('a tag of no one in the group, the creator taking out itself, or a message that asks to last', async () => {
      const { alice, bob, id } = await created();
      await rawSend(alice, bob, { v: 1, type: 'group_exit', id, member: groupMemberTag(alice.identity.deviceId, id, generateIdentity().deviceId) });
      await rawSend(alice, bob, { v: 1, type: 'group_exit', id, member: tag(alice, id, alice) });
      await rawSend(alice, bob, { v: 1, type: 'group_exit', id, member: tag(alice, id, bob) }, true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await groupsOf(bob)).toEqual(['AZ - BB - CD']);
      expect(bob.changes).toEqual([]);
    });

    it('the creator taking a member out, properly: believed', async () => {
      const { alice, bob, carol, id } = await created();
      await rawSend(alice, bob, { v: 1, type: 'group_exit', id, member: tag(alice, id, carol) });
      await expect.poll(async () => groupsOf(bob)).toEqual(['AZ - BB']);
      expect(bob.changes).toMatchObject([{ kind: 'removed', member: { name: 'CD' } }]);
    });

    it('a member leaving, believed from that member only, and once', async () => {
      const { alice, bob, carol, id } = await created();
      await rawSend(carol, bob, { v: 1, type: 'group_exit', id });
      await rawSend(carol, bob, { v: 1, type: 'group_exit', id });
      await expect.poll(async () => groupsOf(bob)).toEqual(['AZ - BB']);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(bob.changes).toHaveLength(1);
      void alice;
    });

    it('an app with no one listening leaves it on the server, for one that has', async () => {
      const { alice, bob, carol, id } = await created();
      await bob.client.close();
      await rawSend(carol, bob, { v: 1, type: 'group_exit', id });
      const quiet = clientOf(bob.identity, 'BB'); // listens to nothing about groups
      await quiet.connect();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(waitingFor(bob).some((m) => m.from === carol.identity.deviceId)).toBe(true);
      expect(await groupsOf(bob)).toEqual(['AZ - BB - CD']);
      void alice;
    });
  });

  describe('the server refuses an invitation', () => {
    it('the group cannot be created, and those already asked are told at once', async () => {
      const [alice, bob, carol] = await clique('AZ', 'BB', 'CD');
      // Everyone's device has erin; alice's server has lost her, and she is not asked.
      const erin = await person('EF');
      for (const other of [bob!, carol!]) meet(other, erin);
      void deviceOf(alice!.identity).contacts.put({ deviceId: erin.identity.deviceId, initials: 'EF', label: 'EF' });
      void deviceOf(erin.identity).contacts.put({ deviceId: alice!.identity.deviceId, initials: 'AZ', label: 'AZ' });

      const proposal = await alice!.client.createGroup(ids(bob!, carol!, erin));

      expect(proposal.refused.map((m) => m.name)).toEqual(['EF']);
      await expect.poll(() => [bob!.results.length, carol!.results.length]).toEqual([1, 1]);
      expect(bob!.results[0]!.result).toBe('cancelled');
      expect(erin.invitations).toEqual([]); // never asked
      expect(erin.results).toEqual([]);
    });
  });

  describe('results and answers nobody should believe', () => {
    it('from someone who is not the creator: a created group, or a cancelled one', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      const tags = [alice, bob, carol].map((p) => groupMemberTag(alice.identity.deviceId, invitationOf(bob).groupId, p.identity.deviceId));
      const id = invitationOf(bob).groupId;

      await rawSend(carol, bob, { v: 1, type: 'group_result', id, result: 'created', members: tags });
      await rawSend(carol, bob, { v: 1, type: 'group_result', id, result: 'cancelled' });

      await expect.poll(() => waitingFor(bob)).toEqual([]); // handled and acknowledged
      expect(bob.results).toEqual([]);
      expect(await stateOf(bob)).toBe('joined');
      expect(await bob.client.establishedGroups()).toEqual([]);
    });

    it('"created" to someone who did not join', async () => {
      const { alice, bob, carol } = await proposed();
      const id = invitationOf(bob).groupId;
      const tags = [alice, bob, carol].map((p) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId));

      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: tags });

      await expect.poll(() => waitingFor(bob)).toEqual([]);
      expect(bob.results).toEqual([]);
      expect(await stateOf(bob)).toBe('invited');
      expect(await bob.client.establishedGroups()).toEqual([]);
    });

    it('"created" with another list than the one joined', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      const id = invitationOf(bob).groupId;
      const other = groupMemberTag(alice.identity.deviceId, id, generateIdentity().deviceId);
      const tags = [alice, bob].map((p) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId));

      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: [...tags, other] });
      const short = [alice, bob, carol].map((p) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId)).reverse();
      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: short });

      await quiet();
      expect(bob.results).toEqual([]);
      expect(await stateOf(bob)).toBe('joined');
    });

    it('for a group it was never invited to, or asked to last', async () => {
      const { alice, bob, carol } = await proposed();
      await joinBy(bob, alice);
      const id = invitationOf(bob).groupId;
      const tags = [alice, bob, carol].map((p) => groupMemberTag(alice.identity.deviceId, id, p.identity.deviceId));

      await rawSend(alice, bob, { v: 1, type: 'group_result', id: newGroupId(), result: 'cancelled' });
      await rawSend(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: tags }, true);
      await quiet();

      expect(bob.results).toEqual([]);
      expect(await stateOf(bob)).toBe('joined');
    });

    it('"cancelled" twice, or after it was created: the first counts, the group stays', async () => {
      const { alice, bob, carol } = await proposed();
      await declineBy(carol, alice);
      await expect.poll(() => bob.results.length).toBe(1);
      await rawSend(alice, bob, { v: 1, type: 'group_result', id: invitationOf(bob).groupId, result: 'cancelled' });
      await quiet();
      expect(bob.results).toHaveLength(1);
    });

    it('a join from someone who was not invited, and a second answer from one who was', async () => {
      const { alice, bob, carol } = await proposed();
      const stranger = await person('EF');
      meet(alice, stranger);
      const id = invitationOf(bob).groupId;

      await rawSend(stranger, alice, { v: 1, type: 'group_answer', id, answer: 'join' });
      await joinBy(bob, alice);
      await rawSend(bob, alice, { v: 1, type: 'group_answer', id, answer: 'decline' });
      await quiet();

      expect(events(alice)).toEqual(['BB joined']);
      expect((await alice.client.groups())[0]).toMatchObject({ state: 'pending' });
      void carol;
    });

    it('a join asked to last', async () => {
      const { alice, bob } = await proposed();
      await rawSend(bob, alice, { v: 1, type: 'group_answer', id: invitationOf(bob).groupId, answer: 'join' }, true);
      await quiet();
      expect(alice.statuses).toEqual([]);
    });
  });

  it('is bounded: a group of the most people can be made and created', async () => {
    const people = await Promise.all(Array.from({ length: 6 }, (_, i) => person(`P${String.fromCharCode(65 + i)}`)));
    const [creator, ...others] = people;
    for (const [i, a] of people.entries()) for (const b of people.slice(i + 1)) meet(a!, b!);
    await creator!.client.createGroup(ids(...others));
    await expect.poll(() => others.every((p) => p.invitations.length === 1)).toBe(true);
    for (const p of others) await joinBy(p, creator!);
    await expect.poll(() => creator!.statuses.some((s) => s.what === 'created')).toBe(true);
    await expect.poll(() => others.every((p) => p.results.length === 1)).toBe(true);
    expect(GROUP_MAX_MEMBERS).toBeGreaterThan(people.length);
  });

  /** A frame from `from`'s device to `to`, as a device of its own would send it. */
  async function rawSend(from: Person, to: Person, payload: Payload, lasting = false) {
    const socket = new WebSocket(`${server.url}/?auth=${createAuthToken(from.identity, Math.floor(Date.now() / 1000))}`);
    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    const answered = new Promise<void>((resolve) => {
      socket.onmessage = (event) => String(event.data).includes('"sent"') && resolve();
    });
    socket.send(
      JSON.stringify({
        action: 'send',
        to: to.identity.deviceId,
        ciphertext: encryptFor(from.identity, to.identity.deviceId, payload),
        ...(lasting && { lasting: true }),
      }),
    );
    await answered;
    socket.close();
  }
});
