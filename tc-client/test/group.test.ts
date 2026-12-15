// Whether a group can exist, decided where it can be: on each device, from its own
// contacts (design/DECISIONS.md D28). The pure part, then the whole path through the
// local server.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createAuthToken,
  decryptFrom,
  encryptFor,
  generateIdentity,
  groupMemberTag,
  init,
  newGroupId,
  type Identity,
} from 'tc-crypto';
import {
  GROUP_MAX_MEMBERS,
  GROUP_MIN_MEMBERS,
  type DeviceId,
  type GroupInvitePayload,
  type Payload,
} from 'tc-protocol';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  examineInvitation,
  GroupRefused,
  MemoryContactBook,
  memoryProposalBook,
  memorySentBook,
  NotAContact,
  TcClient,
  type Contact,
  type GroupInvitation,
  type GroupMember,
  type GroupStatus,
  type GroupStatusEvent,
  type ProposalBook,
  type SentBook,
} from '../src';

beforeAll(() => init());

const contact = (identity: Identity, label: string): Contact => ({
  deviceId: identity.deviceId,
  initials: label.replace(/\d/g, '') || 'XX',
  label,
});

describe('examineInvitation', () => {
  const [me, creatorId, bobId, carolId, strangerId] = Array.from({ length: 5 }, () => generateIdentity());
  const creator = contact(creatorId, 'AZ');
  const id = newGroupId();
  const tags = (...members: Identity[]) => members.map((m) => groupMemberTag(creator.deviceId, id, m.deviceId));
  const invite = (...members: Identity[]): GroupInvitePayload => ({
    v: 1,
    type: 'group_invite',
    id,
    members: tags(...members),
  });
  const look = (payload: GroupInvitePayload, contacts: Contact[]) =>
    examineInvitation('m1', me.deviceId, 'ME', creator, payload, contacts);

  it('is joinable when the device is in it and has met everyone else', () => {
    const seen = look(invite(creatorId, me, bobId), [creator, contact(bobId, 'BB')]);
    expect(seen).toEqual({
      messageId: 'm1',
      creator: { deviceId: creatorId.deviceId, name: 'AZ' },
      groupId: id,
      name: 'AZ - ME - BB',
      members: [
        { deviceId: creatorId.deviceId, name: 'AZ' },
        { deviceId: bobId.deviceId, name: 'BB' },
      ],
      strangers: 0,
      listed: true,
      joinable: true,
    });
  });

  it('names members by what this device calls them, alias included', () => {
    const seen = look(invite(creatorId, me, bobId), [creator, { ...contact(bobId, 'BB'), alias: 'Bobby' }]);
    expect(seen.members.map((m) => m.name)).toEqual(['AZ', 'Bobby']);
  });

  describe('the name of the group (D28)', () => {
    it('is everyone\'s name, in the order the creator listed them, this device as itself wherever it is', () => {
      const everyone = [creator, contact(bobId, 'BB'), contact(carolId, 'CD')];
      expect(look(invite(creatorId, bobId, me, carolId), everyone).name).toBe('AZ - BB - ME - CD');
      expect(look(invite(creatorId, me, bobId, carolId), everyone).name).toBe('AZ - ME - BB - CD');
    });

    it('uses the nickname this device gave a person, not their initials — on this device only', () => {
      const seen = look(invite(creatorId, me, bobId), [{ ...creator, alias: 'Coach' }, contact(bobId, 'BB')]);
      expect(seen.name).toBe('Coach - ME - BB');
    });

    it('uses the label that tells two people with the same initials apart', () => {
      const seen = look(invite(creatorId, me, bobId), [creator, contact(bobId, 'BB2')]);
      expect(seen.name).toBe('AZ - ME - BB2');
    });

    it('puts a ? where someone is not known, in their place — and nothing else of them', () => {
      const seen = look(invite(creatorId, carolId, me, bobId), [creator, contact(bobId, 'BB')]);
      expect(seen.name).toBe('AZ - ? - ME - BB');
      expect(seen.name).not.toContain(carolId.deviceId);
    });
  });

  it('is not joinable if someone in it has not been met — and only counts them', () => {
    const seen = look(invite(creatorId, me, bobId, carolId), [creator, contact(bobId, 'BB')]);
    expect(seen.joinable).toBe(false);
    expect(seen.strangers).toBe(1);
    expect(seen.name).toBe('AZ - ME - BB - ?');
    expect(seen.members.map((m) => m.name)).toEqual(['AZ', 'BB']);
    // nothing of the one it has not met: not a device id, not a name
    expect(JSON.stringify(seen)).not.toContain(carolId.deviceId);
  });

  it('counts every stranger', () => {
    const seen = look(invite(creatorId, me, bobId, carolId, strangerId), [creator]);
    expect(seen.strangers).toBe(3);
    expect(seen.joinable).toBe(false);
    expect(seen.name).toBe('AZ - ME - ? - ? - ?');
  });

  it('is not joinable if this device is not in the list, whatever else is true', () => {
    const seen = look(invite(creatorId, bobId), [creator, contact(bobId, 'BB')]);
    expect(seen.joinable).toBe(false);
    expect(seen.listed).toBe(false);
  });

  it('is not joinable if its creator is not in the list it sent', () => {
    const seen = look(invite(me, bobId), [creator, contact(bobId, 'BB')]);
    expect(seen.joinable).toBe(false);
    expect(seen.strangers).toBe(0);
  });

  it('does not take a contact for a member because of its device id: only the tag counts', () => {
    // a list for another group of the same creator names nobody here
    const other: GroupInvitePayload = { ...invite(creatorId, me, bobId), id: newGroupId() };
    const seen = look(other, [creator, contact(bobId, 'BB')]);
    expect(seen.joinable).toBe(false);
  });

  it('knows a contact is not a member of a group made by someone else', () => {
    const forged: GroupInvitePayload = {
      ...invite(creatorId, me, bobId),
      members: [
        groupMemberTag(bobId.deviceId, id, creatorId.deviceId),
        groupMemberTag(bobId.deviceId, id, me.deviceId),
        groupMemberTag(bobId.deviceId, id, bobId.deviceId),
      ],
    };
    expect(look(forged, [creator, contact(bobId, 'BB')]).joinable).toBe(false);
  });
});

describe('groups, through the server', () => {
  let server: LocalServer;
  const clients: TcClient[] = [];
  const books = new Map<string, MemoryContactBook>();
  const sentBooks = new Map<string, SentBook>();
  const proposalBooks = new Map<string, ProposalBook>();
  const proposalsOf = (i: Identity) =>
    proposalBooks.get(i.deviceId) ?? proposalBooks.set(i.deviceId, memoryProposalBook()).get(i.deviceId)!;
  const bookOf = (i: Identity) => books.get(i.deviceId) ?? books.set(i.deviceId, new MemoryContactBook()).get(i.deviceId)!;
  const sentBookOf = (i: Identity) =>
    sentBooks.get(i.deviceId) ?? sentBooks.set(i.deviceId, memorySentBook()).get(i.deviceId)!;

  interface Person {
    identity: Identity;
    client: TcClient;
    invitations: GroupInvitation[];
    /** what its device was told of the groups it proposed: the group, and who said so */
    statuses: Array<{ status: GroupStatus; from: GroupMember; what: GroupStatusEvent }>;
  }

  /** Online, listening for invitations, with its own contact book. */
  async function person(label: string, { listening = true } = {}): Promise<Person> {
    const identity = generateIdentity();
    labels.set(identity.deviceId, label);
    const client = new TcClient(identity, server.url, bookOf(identity), sentBookOf(identity), proposalsOf(identity));
    clients.push(client);
    client.setOwnInitials(label as never);
    const invitations: GroupInvitation[] = [];
    const statuses: Person['statuses'] = [];
    if (listening) {
      client.onGroupInvite((i) => invitations.push(i));
      client.onGroupStatus((status, from, what) => statuses.push({ status, from, what }));
    }
    await client.connect();
    return { identity, client, invitations, statuses };
  }
  const labels = new Map<string, string>();

  /** Met in person: in both books, and on the server. */
  function meet(a: Person, b: Person) {
    metOnServer(a, b);
    metInBooks(a, b);
  }
  const metOnServer = (a: Person, b: Person) => server.store.addContact(a.identity.deviceId, b.identity.deviceId);
  function metInBooks(a: Person, b: Person) {
    void bookOf(a.identity).put(contactFor(b));
    void bookOf(b.identity).put(contactFor(a));
  }
  const contactFor = (p: Person): Contact => {
    const label = labels.get(p.identity.deviceId)!;
    return { deviceId: p.identity.deviceId, initials: label, label };
  };
  const ids = (...people: Person[]): DeviceId[] => people.map((p) => p.identity.deviceId);

  beforeEach(async () => {
    books.clear();
    sentBooks.clear();
    proposalBooks.clear();
    labels.clear();
    server = await startLocalServer();
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await server.close();
  });

  it('invites each person, who is told who else is in and that they can join', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol);

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.name).toBe('AZ - BB - CD'); // no name to choose: everyone's, with " - "
    expect(proposal.invited.map((m) => m.name)).toEqual(['BB', 'CD']);
    expect(proposal.refused).toEqual([]);
    await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
    expect(bob.invitations[0]).toMatchObject({
      creator: { deviceId: alice.identity.deviceId, name: 'AZ' },
      groupId: proposal.groupId,
      name: 'AZ - BB - CD',
      strangers: 0,
      joinable: true,
    });
    expect(carol.invitations[0]!.name).toBe('AZ - BB - CD');
    expect(bob.invitations[0]!.members.map((m) => m.name).sort()).toEqual(['AZ', 'CD']);
    expect(carol.invitations[0]!.members.map((m) => m.name).sort()).toEqual(['AZ', 'BB']);
    // the creator is not invited to its own group
    expect(alice.invitations).toEqual([]);
  });

  it('lets the creator create a group whose members have not met, and tells the ones who have not that they cannot join', async () => {
    // The creator knows both; the two know only the creator. It cannot know — and no one
    // is asked: each invitee finds out from its own contacts.
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.invited).toHaveLength(2);
    await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
    for (const seen of [bob.invitations[0]!, carol.invitations[0]!]) {
      expect(seen.joinable).toBe(false);
      expect(seen.strangers).toBe(1);
      expect(seen.members.map((m) => m.name)).toEqual(['AZ']);
    }
    // each names the group as far as it knows it, the other as ?
    expect(bob.invitations[0]!.name).toBe('AZ - BB - ?');
    expect(carol.invitations[0]!.name).toBe('AZ - ? - CD');
  });

  it('is decided by the devices alone: a server that has lost every contact changes nothing', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    // Bob and Carol met, as their own devices know; the server only has the creator's.
    metOnServer(alice, bob);
    metOnServer(alice, carol);
    metInBooks(alice, bob);
    metInBooks(alice, carol);
    metInBooks(bob, carol);
    expect(await server.store.isContact(bob.identity.deviceId, carol.identity.deviceId)).toBe(false);

    await alice.client.createGroup(ids(bob, carol));

    await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
    expect(bob.invitations[0]!.joinable).toBe(true);
    expect(carol.invitations[0]!.joinable).toBe(true);
  });

  it('is decided by the devices alone: a server that believes two have met does not make them', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    metOnServer(bob, carol); // the server has them; neither device does

    await alice.client.createGroup(ids(bob, carol));

    await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
    expect(bob.invitations[0]!.joinable).toBe(false);
    expect(carol.invitations[0]!.joinable).toBe(false);
  });

  it('is half known on one device: the one who has not met the other cannot join', async () => {
    // A half contact, as after a lost acknowledgement: Bob has Carol, Carol does not have Bob.
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    void bookOf(bob.identity).put(contactFor(carol));

    await alice.client.createGroup(ids(bob, carol));

    await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
    expect(bob.invitations[0]!.joinable).toBe(true);
    expect(carol.invitations[0]!.joinable).toBe(false);
  });

  it('asks the server nothing about a group, and it learns nothing: an invitation is a message', async () => {
    // Nobody listening, so nothing is acknowledged and the server still holds everything.
    const [alice, bob, carol] = [
      await person('AZ'),
      await person('BB', { listening: false }),
      await person('CD', { listening: false }),
    ];
    meet(alice, bob);
    meet(alice, carol);
    const frames: string[] = [];
    const upstream = (alice.client as unknown as { socket: WebSocket }).socket;
    const send = upstream.send.bind(upstream);
    upstream.send = (data: Parameters<typeof send>[0]) => {
      frames.push(String(data));
      send(data);
    };

    const proposal = await alice.client.createGroup(ids(bob, carol));

    // Only `send` frames: one per invitee, as for any message.
    const actions = frames.map((f) => (JSON.parse(f) as { action: string }).action);
    expect(actions).toEqual(['send', 'send']);
    // What the server keeps: ordinary envelopes to each invitee, ciphertext only.
    const stored = [...server.store.messages.values()];
    expect(stored.map((m) => m.to).sort()).toEqual(ids(bob, carol).sort());
    for (const envelope of stored) {
      expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'expiresAt', 'from', 'id', 'sentAt', 'to']);
      const everything = JSON.stringify(envelope) + JSON.stringify(frames);
      expect(everything).not.toContain('Secret Tennis');
      expect(everything).not.toContain(proposal.groupId);
      expect(everything).not.toContain('group');
    }
  });

  it('is acknowledged like a message when an app has it, and waits on the server for one that has no taste for it', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD', { listening: false })];
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol); // nobody cancels it: the only thing waiting for carol is the invitation

    await alice.client.createGroup(ids(bob, carol));

    await expect.poll(() => bob.invitations.length).toBe(1);
    const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);
    await expect.poll(() => waitingFor(bob)).toEqual([]); // given to the app: gone from the server (D9)
    expect(waitingFor(carol)).toHaveLength(1); // nobody to give it to: kept, up to its day (D8)
    expect(waitingFor(carol)[0]!.expiresAt).toBeDefined();
  });

  it('reaches someone offline when they connect', async () => {
    const [alice, bob] = [await person('AZ'), await person('BB')];
    const carolIdentity = generateIdentity();
    labels.set(carolIdentity.deviceId, 'CD');
    const carol: Person = { identity: carolIdentity, client: undefined as unknown as TcClient, invitations: [], statuses: [] };
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol);

    await alice.client.createGroup([bob.identity.deviceId, carolIdentity.deviceId]);
    const late = new TcClient(carolIdentity, server.url, bookOf(carolIdentity), sentBookOf(carolIdentity));
    clients.push(late);
    late.setOwnInitials('CD');
    late.onGroupInvite((i) => carol.invitations.push(i));
    await late.connect();

    await expect.poll(() => carol.invitations.length).toBe(1);
    expect(carol.invitations[0]!.joinable).toBe(true);
    expect(carol.invitations[0]!.name).toBe('AZ - BB - CD');
  });

  it('is recorded as an invitation sent: it is awaited as seen, never as read', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);

    await alice.client.createGroup(ids(bob, carol));
    await expect.poll(() => bob.invitations.length).toBe(1);

    const id = bob.invitations[0]!.messageId;
    const book = sentBookOf(alice.identity);
    expect(await book.take(bob.identity.deviceId, [id], 'read')).toEqual([]);
    expect(await book.take(bob.identity.deviceId, [id], 'downloaded')).toEqual([]);
    expect(await book.take(bob.identity.deviceId, [id], 'invitation_seen')).toMatchObject([{ id, groupId: bob.invitations[0]!.groupId }]);
    expect(await book.take(bob.identity.deviceId, [id], 'invitation_seen')).toEqual([]);
  });

  it('is not shown from someone who is not a contact of the invitee', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    // Alice has met Carol, and the server thinks so; Carol has never met Alice.
    metOnServer(alice, carol);
    void bookOf(alice.identity).put(contactFor(carol));
    meet(alice, bob);

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.invited).toHaveLength(2);
    await expect.poll(() => bob.invitations.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(carol.invitations).toEqual([]);
  });

  it('reports an invitee the server does not have as a contact, and still invites the others', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    metInBooks(alice, carol); // the server has lost this one

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.invited.map((m) => m.name)).toEqual(['BB']);
    expect(proposal.refused.map((m) => m.name)).toEqual(['CD']);
    await expect.poll(() => bob.invitations.length).toBe(1);
    expect(carol.invitations).toEqual([]);
  });

  it('does not ignore a message that asks to last: only receipts do', async () => {
    const [alice, bob] = [await person('AZ'), await person('BB')];
    meet(alice, bob);
    const id = newGroupId();
    const payload: GroupInvitePayload = {
      v: 1,
      type: 'group_invite',
      id,
      members: [alice.identity.deviceId, bob.identity.deviceId, generateIdentity().deviceId].map((d) => groupMemberTag(alice.identity.deviceId, id, d)),
    };
    const socket = new WebSocket(
      `${server.url}/?auth=${createAuthToken(alice.identity, Math.floor(Date.now() / 1000))}`,
    );
    await new Promise((resolve) => socket.once('open', resolve));
    socket.send(
      JSON.stringify({ action: 'send', to: bob.identity.deviceId, ciphertext: encryptFor(alice.identity, bob.identity.deviceId, payload), lasting: true }),
    );

    // given neither to the app nor left to wait forever
    await expect.poll(() => [...server.store.messages.values()].filter((m) => m.to === bob.identity.deviceId)).toEqual([]);
    expect(bob.invitations).toEqual([]);
    socket.close();
  });

  describe('refuses, before anything is sent', () => {
    async function refused(members: (all: Person[]) => DeviceId[], error: new (...a: never[]) => Error) {
      const people = [await person('AZ'), await person('BB'), await person('CD')];
      meet(people[0]!, people[1]!);
      meet(people[0]!, people[2]!);
      await expect(people[0]!.client.createGroup(members(people))).rejects.toBeInstanceOf(error);
      expect(server.store.messages.size).toBe(0);
    }

    it('someone who is not a contact — even if the others are', () =>
      refused(([, bob, carol]) => [bob!.identity.deviceId, carol!.identity.deviceId, generateIdentity().deviceId], NotAContact));
    it('nobody to invite', () => refused(() => [], GroupRefused));
    it('a group of two: a group is three at least, the creator included', () =>
      refused(([, bob]) => ids(bob!), GroupRefused));
    it('someone twice', () => refused(([, bob, carol]) => ids(bob!, carol!, bob!), GroupRefused));
    it('someone twice, making up the number', () => refused(([, bob]) => ids(bob!, bob!), GroupRefused));
    it('yourself', () => refused(([alice, bob]) => ids(bob!, alice!), GroupRefused));
    it('too many people', async () => {
      const alice = await person('AZ');
      const crowd = Array.from({ length: GROUP_MAX_MEMBERS }, () => generateIdentity().deviceId);
      await expect(alice.client.createGroup(crowd)).rejects.toBeInstanceOf(GroupRefused);
      expect(server.store.messages.size).toBe(0);
    });

    it('says how many it takes', async () => {
      const [alice, bob] = [await person('AZ'), await person('BB')];
      meet(alice, bob);
      await expect(alice.client.createGroup(ids(bob))).rejects.toThrow(
        `a group is at least ${GROUP_MIN_MEMBERS} people, you included: invite at least ${GROUP_MIN_MEMBERS - 1}`,
      );
    });
  });

  it('takes the most people a group can have', async () => {
    const alice = await person('AZ');
    const others = Array.from({ length: GROUP_MAX_MEMBERS - 1 }, () => generateIdentity());
    for (const other of others) {
      server.store.addContact(alice.identity.deviceId, other.deviceId);
      await bookOf(alice.identity).put({ deviceId: other.deviceId, initials: 'XX', label: other.deviceId.slice(0, 6) });
    }

    const proposal = await alice.client.createGroup(others.map((o) => o.deviceId));

    expect(proposal.invited).toHaveLength(GROUP_MAX_MEMBERS - 1);
  }, 30_000);

  it('takes the fewest people a group can have: the creator and two', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.invited).toHaveLength(GROUP_MIN_MEMBERS - 1);
  });

  it('gives each group an id of its own, and the same name to the same people', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol);

    const first = await alice.client.createGroup(ids(bob, carol));
    const second = await alice.client.createGroup(ids(bob, carol));

    expect(first.groupId).not.toBe(second.groupId);
    expect(first.name).toBe(second.name);
    await expect.poll(() => bob.invitations.length).toBe(2);
    expect(bob.invitations.map((i) => i.name)).toEqual(['AZ - BB - CD', 'AZ - BB - CD']);
  });

  it('names a group with the nickname its owner gave: hers, and no one else\'s', async () => {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol);
    await bookOf(alice.identity).put({ ...contactFor(bob), alias: 'Bobby' });

    const proposal = await alice.client.createGroup(ids(bob, carol));

    expect(proposal.name).toBe('AZ - Bobby - CD'); // her name for him
    await expect.poll(() => bob.invitations.length).toBe(1);
    expect(bob.invitations[0]!.name).toBe('AZ - BB - CD'); // his own initials for himself
    expect((await alice.client.groups())[0]!.name).toBe('AZ - Bobby - CD');
  });

  describe('the creator is told, by itself, that the group cannot be created (D28)', () => {
    /** A frame from `from` to `to`, as a device of its own would send it: answered once the server has it. */
    async function rawSend(from: Identity, to: DeviceId, payload: Payload, lasting = false) {
      const socket = new WebSocket(`${server.url}/?auth=${createAuthToken(from, Math.floor(Date.now() / 1000))}`);
      await new Promise((resolve) => socket.once('open', resolve));
      const sent = new Promise((resolve) => socket.on('message', (data) => data.toString().includes('"sent"') && resolve(0)));
      socket.send(JSON.stringify({ action: 'send', to, ciphertext: encryptFor(from, to, payload), ...(lasting && { lasting: true }) }));
      await sent;
      socket.close();
    }
    const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);
    const names = (members: GroupMember[]) => members.map((m) => m.name).sort();

    it('says so when two invitees have not met: all or nothing, with who said it', async () => {
      const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);

      const proposal = await alice.client.createGroup(ids(bob, carol));

      await expect.poll(() => alice.statuses.length).toBe(2);
      expect(names(alice.statuses.map((s) => s.from))).toEqual(['BB', 'CD']);
      for (const { status } of alice.statuses) {
        expect(status).toMatchObject({ groupId: proposal.groupId, name: 'AZ - BB - CD', state: 'cannot_be_created' });
      }
      // after the first answer it was already final; the second only adds who
      expect(names(alice.statuses[0]!.status.cannotJoin)).toHaveLength(1);
      const [group] = await alice.client.groups();
      expect(group).toMatchObject({ groupId: proposal.groupId, state: 'cannot_be_created' });
      expect(names(group!.invited)).toEqual(['BB', 'CD']);
      expect(names(group!.cannotJoin)).toEqual(['BB', 'CD']);
      // the answers were handed to the app, so the server let go of them
      await expect.poll(() => waitingFor(alice)).toEqual([]);
    });

    it('hears only from those who are affected: whoever has met everyone says nothing', async () => {
      const [alice, bob, carol, dave] = [await person('AZ'), await person('BB'), await person('CD'), await person('DE')];
      for (const other of [bob, carol, dave]) meet(alice, other);
      meet(bob, carol);
      meet(bob, dave); // carol and dave have not met

      await alice.client.createGroup(ids(bob, carol, dave));

      await expect.poll(() => alice.statuses.length).toBe(2);
      const [group] = await alice.client.groups();
      expect(names(group!.cannotJoin)).toEqual(['CD', 'DE']);
      expect(names(group!.invited)).toEqual(['BB', 'CD', 'DE']);
      expect(bob.invitations[0]!.joinable).toBe(true); // and bob said nothing
    });

    it('stays pending when everyone has met everyone: nothing is said', async () => {
      const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);
      meet(bob, carol);

      const proposal = await alice.client.createGroup(ids(bob, carol));
      await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(alice.statuses).toEqual([]);
      expect(waitingFor(alice)).toEqual([]);
      expect(await alice.client.groups()).toEqual([
        {
          groupId: proposal.groupId,
          name: 'AZ - BB - CD',
          state: 'pending',
          invited: proposal.invited,
          cannotJoin: [],
          joined: [],
          declined: [],
          unsent: [],
          seen: [],
        },
      ]);
    });

    it('is a pending proposal for a day, then expired — and a failure stays one', async () => {
      const book = memoryProposalBook();
      const alice = generateIdentity();
      const bob = generateIdentity();
      const id = newGroupId();
      const now = Math.floor(Date.now() / 1000);
      await book.put({ id, createdAt: now - 24 * 60 * 60 - 1, invitees: [bob.deviceId], cannotJoin: [], seen: [], joined: [], declined: [], unsent: [], told: [], failed: false, created: false });
      const other = newGroupId();
      await book.put({ id: other, createdAt: now - 24 * 60 * 60 - 1, invitees: [bob.deviceId], cannotJoin: [bob.deviceId], seen: [], joined: [], declined: [], unsent: [], told: [], failed: true, created: false });
      await bookOf(alice).put({ deviceId: bob.deviceId, initials: 'BB', label: 'BB' });

      const client = new TcClient(alice, server.url, bookOf(alice), memorySentBook(), book);

      expect((await client.groups()).map((g) => [g.groupId, g.state])).toEqual([
        [id, 'expired'],
        [other, 'cannot_be_created'],
      ]);
      expect((await client.groups())[0]!.name).toBe('You - BB'); // before it is told its own initials
    });

    it('says nothing more than that: what travels is an ordinary message, with no names', async () => {
      // Alice has nobody listening: the answers stay where the server keeps them.
      const [alice, bob, carol] = [await person('AZ', { listening: false }), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);

      const proposal = await alice.client.createGroup(ids(bob, carol));

      await expect.poll(() => waitingFor(alice).length).toBe(2);
      for (const envelope of waitingFor(alice)) {
        expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'expiresAt', 'from', 'id', 'sentAt', 'to']); // not lasting
        expect(envelope.ciphertext).not.toContain('cannot_join');
        expect(decryptFrom(alice.identity, envelope.from, envelope.ciphertext)).toEqual({
          v: 1,
          type: 'group_answer',
          id: proposal.groupId,
          answer: 'cannot_join',
        });
      }
      expect((await alice.client.groups())[0]!.state).toBe('pending'); // nobody has heard it yet
    });

    it('waits for a creator that is away, and tells it when it is back', async () => {
      // Alice proposes with nobody of hers listening, and is gone before any answer.
      const [alice, bob, carol] = [await person('AZ', { listening: false }), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);
      const proposal = await alice.client.createGroup(ids(bob, carol));
      await alice.client.close(); // gone before anyone answers — or, at least, before it hears

      await expect.poll(() => waitingFor(alice).length).toBeGreaterThan(0);
      const back = new TcClient(alice.identity, server.url, bookOf(alice.identity), sentBookOf(alice.identity), proposalsOf(alice.identity));
      clients.push(back);
      const heard: GroupStatus[] = [];
      back.onGroupStatus((status) => heard.push(status));
      await back.connect();

      await expect.poll(() => heard.length).toBeGreaterThan(0);
      expect(heard[0]).toMatchObject({ groupId: proposal.groupId, state: 'cannot_be_created' });
      await expect.poll(async () => (await back.groups())[0]!.cannotJoin.length).toBe(2);
    });

    describe('believes an answer only when it should', () => {
      async function proposed() {
        // Bob and Dave are asked, and have not met; Carol is Alice's contact too, and is not.
        const [alice, bob, carol, dave] = [
          await person('AZ'),
          await person('BB', { listening: false }),
          await person('CD', { listening: false }),
          await person('DE', { listening: false }),
        ];
        meet(alice, bob);
        meet(alice, carol);
        meet(alice, dave);
        const proposal = await alice.client.createGroup(ids(bob, dave));
        const answer = (id = proposal.groupId): Payload => ({ v: 1, type: 'group_answer', id, answer: 'cannot_join' });
        return { alice, bob, carol, proposal, answer };
      }
      const settled = (alice: Person) => expect.poll(() => waitingFor(alice)).toEqual([]);

      it('from someone who was not invited to that group', async () => {
        const { alice, carol, answer } = await proposed(); // carol is alice's contact, but was not asked
        await rawSend(carol.identity, alice.identity.deviceId, answer());
        await settled(alice);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(alice.statuses).toEqual([]);
        expect((await alice.client.groups())[0]!.state).toBe('pending');
      });

      it('for a group that was never proposed', async () => {
        const { alice, bob, answer } = await proposed();
        await rawSend(bob.identity, alice.identity.deviceId, answer(newGroupId()));
        await settled(alice);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(alice.statuses).toEqual([]);
      });

      it('once: the same answer again counts for nothing', async () => {
        const { alice, bob, answer } = await proposed();
        await rawSend(bob.identity, alice.identity.deviceId, answer());
        await rawSend(bob.identity, alice.identity.deviceId, answer());
        await settled(alice);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(alice.statuses).toHaveLength(1);
      });

      it('not when it asks to last: only receipts may', async () => {
        const { alice, bob, answer } = await proposed();
        await rawSend(bob.identity, alice.identity.deviceId, answer(), true);
        await settled(alice); // acknowledged, not left to wait for ever
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(alice.statuses).toEqual([]);
        expect((await alice.client.groups())[0]!.state).toBe('pending');
      });

      it('from someone who is not a contact: not shown, not acknowledged', async () => {
        const { alice, bob, answer } = await proposed();
        await alice.client.removeContact(bob.identity.deviceId);
        // the removal deleted what waited; a later answer from bob is from a stranger
        void bookOf(bob.identity).put(contactFor(alice));
        metOnServer(alice, bob);
        await rawSend(bob.identity, alice.identity.deviceId, answer());
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(alice.statuses).toEqual([]);
        expect(waitingFor(alice)).toHaveLength(1);
      });
    });

    it('does not answer an invitation that does not list it', async () => {
      const [alice, bob] = [await person('AZ', { listening: false }), await person('BB')];
      meet(alice, bob);
      const id = newGroupId();
      const strangers = [generateIdentity(), generateIdentity()];
      const payload: GroupInvitePayload = {
        v: 1,
        type: 'group_invite',
        id,
        members: [alice.identity, ...strangers].map((m) => groupMemberTag(alice.identity.deviceId, id, m.deviceId)),
      };
      await rawSend(alice.identity, bob.identity.deviceId, payload);

      await expect.poll(() => bob.invitations.length).toBe(1);
      expect(bob.invitations[0]).toMatchObject({ listed: false, joinable: false });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(waitingFor(alice)).toEqual([]);
    });

    it('cannot be created when the server would not take an invitation: that person is never asked', async () => {
      const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
      meet(alice, bob);
      metInBooks(alice, carol); // the server has lost this one

      const proposal = await alice.client.createGroup(ids(bob, carol));

      expect(proposal.refused.map((m) => m.name)).toEqual(['CD']);
      const [group] = await alice.client.groups();
      expect(group).toMatchObject({ state: 'cannot_be_created' });
      expect(names(group!.invited)).toEqual(['BB', 'CD']); // the list every invitation carried
      expect(names(group!.unsent)).toEqual(['CD']);
    });

    it('forgets a person who stops being a contact, and keeps the rest', async () => {
      const [alice, bob, carol] = [await person('AZ', { listening: false }), await person('BB', { listening: false }), await person('CD', { listening: false })];
      meet(alice, bob);
      meet(alice, carol);
      await alice.client.createGroup(ids(bob, carol));

      await alice.client.removeContact(bob.identity.deviceId);

      const [group] = await alice.client.groups();
      expect(names(group!.invited)).toEqual(['CD']);
    });

    it('still tells the creator when the invitee closes the moment it has the invitation', async () => {
      const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);
      await alice.client.createGroup(ids(bob, carol));

      await expect.poll(() => bob.invitations.length).toBe(1);
      await bob.client.close();

      await expect.poll(() => alice.statuses.map((s) => s.from.name)).toContain('BB');
    });

    it('the invitee keeps the invitation until its answer is on its way, and never answers twice', async () => {
      const [alice, bob, carol] = [await person('AZ', { listening: false }), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);
      await alice.client.createGroup(ids(bob, carol));

      await expect.poll(() => waitingFor(bob)).toEqual([]);
      await expect.poll(() => waitingFor(alice).filter((m) => m.from === bob.identity.deviceId).length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(waitingFor(alice).filter((m) => m.from === bob.identity.deviceId)).toHaveLength(1);
    });
  });

  describe('the creator is told that the invitation was seen (D28)', () => {
    async function rawSend(from: Identity, to: DeviceId, payload: Payload, lasting = false) {
      const socket = new WebSocket(`${server.url}/?auth=${createAuthToken(from, Math.floor(Date.now() / 1000))}`);
      await new Promise((resolve) => socket.once('open', resolve));
      const sent = new Promise((resolve) => socket.on('message', (data) => data.toString().includes('"sent"') && resolve(0)));
      socket.send(JSON.stringify({ action: 'send', to, ciphertext: encryptFor(from, to, payload), ...(lasting && { lasting: true }) }));
      await sent;
      socket.close();
    }
    const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);
    const seenBy = (p: Person) => p.statuses.filter((s) => s.what === 'seen');
    /** Alice proposes to bob and carol, who have met each other: nobody says they cannot join. */
    async function proposed(aliceListens = true) {
      const [alice, bob, carol] = [await person('AZ', { listening: aliceListens }), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol);
      meet(bob, carol);
      const proposal = await alice.client.createGroup(ids(bob, carol));
      await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);
      return { alice, bob, carol, proposal };
    }

    it('says so once the person has: who, and that the group is still pending', async () => {
      const { alice, bob, proposal } = await proposed();
      expect(await alice.client.groups().then((g) => g[0]!.seen)).toEqual([]);

      await bob.client.markInvitationSeen(alice.identity.deviceId, [bob.invitations[0]!.messageId]);

      await expect.poll(() => seenBy(alice).length).toBe(1);
      expect(seenBy(alice)[0]!.from).toMatchObject({ deviceId: bob.identity.deviceId, name: 'BB' });
      expect(seenBy(alice)[0]!.status).toMatchObject({ groupId: proposal.groupId, state: 'pending' });
      const [group] = await alice.client.groups();
      expect(group!.seen.map((m) => m.name)).toEqual(['BB']);
      expect(group!.state).toBe('pending'); // seen is not joined, and not refused
    });

    it('is said only when the person says so: receiving an invitation says nothing', async () => {
      const { alice } = await proposed();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(seenBy(alice)).toEqual([]);
      expect(waitingFor(alice)).toEqual([]);
    });

    it('is said once, by each person for their own', async () => {
      const { alice, bob, carol } = await proposed();
      const id = bob.invitations[0]!.messageId;

      await bob.client.markInvitationSeen(alice.identity.deviceId, [id]);
      await bob.client.markInvitationSeen(alice.identity.deviceId, [id]); // nothing left to say
      await carol.client.markInvitationSeen(alice.identity.deviceId, [carol.invitations[0]!.messageId, id]); // bob's is not hers

      await expect.poll(() => seenBy(alice).length).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seenBy(alice)).toHaveLength(2);
      expect((await alice.client.groups())[0]!.seen.map((m) => m.name).sort()).toEqual(['BB', 'CD']);
    });

    it('says nothing for what was not an invitation, or not received from that person', async () => {
      const { alice, bob } = await proposed();
      await bob.client.markInvitationSeen(alice.identity.deviceId, ['an id it never had']);
      await bob.client.markInvitationSeen(alice.identity.deviceId, []);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(waitingFor(alice)).toEqual([]);
      expect(seenBy(alice)).toEqual([]);
    });

    it('is an ordinary message, not lasting, naming the invitation message and nothing of the group', async () => {
      const { alice, bob } = await proposed(false); // nobody listening for alice: it stays on the server
      const id = bob.invitations[0]!.messageId;

      await bob.client.markInvitationSeen(alice.identity.deviceId, [id]);

      await expect.poll(() => waitingFor(alice).filter((m) => m.from === bob.identity.deviceId).length).toBe(1);
      const [envelope] = waitingFor(alice).filter((m) => m.from === bob.identity.deviceId);
      expect(envelope!.expiresAt).toBeDefined(); // not lasting: it goes with the invitation
      expect(decryptFrom(alice.identity, bob.identity.deviceId, envelope!.ciphertext)).toEqual({
        v: 1,
        type: 'group_seen',
        ids: [id],
      });
    });

    it('is not believed from someone naming an invitation sent to another', async () => {
      const { alice, bob, carol } = await proposed();

      await rawSend(carol.identity, alice.identity.deviceId, {
        v: 1,
        type: 'group_seen',
        ids: [bob.invitations[0]!.messageId],
      });

      await expect.poll(() => waitingFor(alice)).toEqual([]); // handled, and acknowledged
      expect(seenBy(alice)).toEqual([]);
      // and it did not use up bob's: he can still say it
      await bob.client.markInvitationSeen(alice.identity.deviceId, [bob.invitations[0]!.messageId]);
      await expect.poll(() => seenBy(alice).length).toBe(1);
    });

    it('is not believed for a message that was not an invitation', async () => {
      const { alice, bob } = await proposed();
      const { messageId } = await alice.client.send(bob.identity.deviceId, 'see you at 8');

      await rawSend(bob.identity, alice.identity.deviceId, { v: 1, type: 'group_seen', ids: [messageId, 'never sent'] });

      await expect.poll(() => waitingFor(alice)).toEqual([]);
      expect(seenBy(alice)).toEqual([]);
    });

    it('is not a read receipt: a read receipt naming an invitation counts for nothing', async () => {
      const { alice, bob } = await proposed();
      const reads: unknown[] = [];
      alice.client.onRead((r) => reads.push(r));

      await rawSend(bob.identity, alice.identity.deviceId, { v: 1, type: 'read', ids: [bob.invitations[0]!.messageId] }, true);

      await expect.poll(() => waitingFor(alice)).toEqual([]);
      expect(reads).toEqual([]);
      expect(seenBy(alice)).toEqual([]);
    });

    it('is not believed when it asks to last: only read and file receipts may', async () => {
      const { alice, bob } = await proposed();

      await rawSend(bob.identity, alice.identity.deviceId, { v: 1, type: 'group_seen', ids: [bob.invitations[0]!.messageId] }, true);

      await expect.poll(() => waitingFor(alice)).toEqual([]);
      expect(seenBy(alice)).toEqual([]);
    });

    it('waits on the server for a creator with nobody listening, and is told when one connects', async () => {
      const { alice, bob } = await proposed(false);
      await bob.client.markInvitationSeen(alice.identity.deviceId, [bob.invitations[0]!.messageId]);
      await expect.poll(() => waitingFor(alice).length).toBeGreaterThan(0);

      const back = new TcClient(alice.identity, server.url, bookOf(alice.identity), sentBookOf(alice.identity), proposalsOf(alice.identity));
      clients.push(back);
      const heard: GroupStatusEvent[] = [];
      back.onGroupStatus((_status, _from, what) => heard.push(what));
      await back.connect();

      await expect.poll(() => heard).toEqual(['seen']);
    });

    it('is independent of "cannot join": the creator hears both, in either order', async () => {
      const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
      meet(alice, bob);
      meet(alice, carol); // bob and carol have not met
      await alice.client.createGroup(ids(bob, carol));
      await expect.poll(() => [bob.invitations.length, carol.invitations.length]).toEqual([1, 1]);

      await bob.client.markInvitationSeen(alice.identity.deviceId, [bob.invitations[0]!.messageId]);

      await expect.poll(() => alice.statuses.filter((s) => s.from.name === 'BB').map((s) => s.what).sort()).toEqual(['cannot_join', 'seen']);
      const [group] = await alice.client.groups();
      expect(group).toMatchObject({ state: 'cannot_be_created' });
      expect(group!.seen.map((m) => m.name)).toEqual(['BB']);
    });

    it('cannot be said by someone who is no longer a contact', async () => {
      const { alice, bob } = await proposed();
      await alice.client.removeContact(bob.identity.deviceId);
      await expect.poll(() => bookOf(bob.identity).contacts.size).toBe(1); // only carol is left

      await expect(bob.client.markInvitationSeen(alice.identity.deviceId, [bob.invitations[0]!.messageId])).rejects.toBeInstanceOf(NotAContact);
    });
  });
});
