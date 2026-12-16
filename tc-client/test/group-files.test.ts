// A file shared with a group (design/DECISIONS.md D23, D24, D29): encrypted once, with one key for
// all, uploaded once; the key in a message to each member, encrypted for that member; a grant for
// each to download it, released as each has it; the file gone after the last. Through the local
// server with its file links, and each device's own books.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import type { DeviceId } from 'tc-protocol';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  groupKey,
  GroupRefused,
  MemoryContactBook,
  memoryGroupBook,
  memoryInvitationBook,
  memoryProposalBook,
  memorySentBook,
  receiveFileBytes,
  sendFileToGroup,
  ServerError,
  TcClient,
  type GroupBook,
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
  invitations: InvitationView[];
  messages: IncomingMessage[];
}

const picture = (length: number) => new Uint8Array(Array.from({ length }, (_, i) => (i * 11 + 5) % 256));

describe('a file shared with a group', () => {
  let server: LocalServer;
  let root: string;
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

  const stored = () => readdirSync(root).filter((name) => !name.startsWith('.'));

  async function connectAgain(p: Person) {
    const device = deviceOf(p.identity);
    p.client = new TcClient(p.identity, server.url, device.contacts, device.sent, device.proposals, device.invitations, device.groups);
    clients.push(p.client);
    p.client.setOwnInitials(p.label as never);
    p.client.onGroupInvite(() => {});
    p.client.onGroupStatus(() => {});
    p.client.onGroupResult(() => {});
    p.client.onGroupChange(() => {});
    p.client.onMessage((m) => p.messages.push(m));
    await p.client.connect();
  }

  async function person(label: string, { online = true } = {}): Promise<Person> {
    const p = { label, identity: generateIdentity(), invitations: [], messages: [] } as unknown as Person;
    p.client = undefined as never;
    if (online) await connectAgain(p);
    return p;
  }

  function meet(a: Person, b: Person) {
    server.store.addContact(a.identity.deviceId, b.identity.deviceId);
    void deviceOf(a.identity).contacts.put({ deviceId: b.identity.deviceId, initials: b.label as never, label: b.label });
    void deviceOf(b.identity).contacts.put({ deviceId: a.identity.deviceId, initials: a.label as never, label: a.label });
  }
  const ids = (...people: Person[]): DeviceId[] => people.map((p) => p.identity.deviceId);
  const refOf = async (p: Person) => (await p.client.establishedGroups())[0]!.ref;
  const waitingFor = (p: Person) => [...server.store.messages.values()].filter((m) => m.to === p.identity.deviceId);

  /** AZ, BB and CD have all met and made a group, created for each. Bob and carol may be away after. */
  async function created() {
    const [alice, bob, carol] = [await person('AZ'), await person('BB'), await person('CD')];
    meet(alice, bob);
    meet(alice, carol);
    meet(bob, carol);
    const proposals: Person[] = [bob, carol];
    for (const p of proposals) p.client.onGroupInvite((i) => p.invitations.push(i as unknown as InvitationView));
    await alice.client.createGroup(ids(bob, carol));
    await expect.poll(() => bob.invitations.length + carol.invitations.length).toBe(2);
    await bob.client.join(alice.identity.deviceId, bob.invitations[0]!.groupId);
    await carol.client.join(alice.identity.deviceId, carol.invitations[0]!.groupId);
    await expect.poll(async () => (await bob.client.establishedGroups()).length + (await carol.client.establishedGroups()).length).toBe(2);
    await expect.poll(() => [alice, bob, carol].flatMap(waitingFor)).toEqual([]);
    return { alice, bob, carol };
  }

  /** What a receiver does with a message carrying a file: link, download, verify, decrypt, acknowledge. */
  const receive = (p: Person, message: IncomingMessage) => receiveFileBytes(p.client, message.file!, fetch as never);

  beforeEach(async () => {
    devices.clear();
    root = mkdtempSync(join(tmpdir(), 'tc-group-files-'));
    server = await startLocalServer(0, '127.0.0.1', { filesRoot: root });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('is encrypted once, with one key for all, and uploaded once — the key in a message to each, encrypted for each', async () => {
    const { alice, bob, carol } = await created();
    await bob.client.close();
    await carol.client.close();
    await new Promise((r) => setTimeout(r, 250));
    const bytes = picture(150_000);

    const { attachment, receipt } = await sendFileToGroup(alice.client, await refOf(alice), { bytes, name: 'trip.png', type: 'image/png' }, 'look');

    expect(receipt.sent.map((s) => s.to.name).sort()).toEqual(['BB', 'CD']);
    expect(receipt.failed).toEqual([]);
    // One object on the server, and it is not the picture.
    expect(stored()).toEqual([attachment.id]);
    expect(readFileSync(join(root, attachment.id)).includes(Buffer.from(bytes.subarray(0, 64)))).toBe(false);
    // Two messages, one per member — not the same ciphertext: each is encrypted for its receiver.
    const [toBob, toCarol] = [waitingFor(bob), waitingFor(carol)];
    expect([toBob.length, toCarol.length]).toEqual([1, 1]);
    expect(toBob[0]!.ciphertext).not.toBe(toCarol[0]!.ciphertext);

    await connectAgain(bob);
    await connectAgain(carol);
    await expect.poll(() => bob.messages.length + carol.messages.length).toBe(2);
    // The same key for both — that is the point — and the same file.
    expect(bob.messages[0]!.file).toEqual(carol.messages[0]!.file);
    expect(bob.messages[0]!.file).toEqual(attachment);
    expect(bob.messages[0]).toMatchObject({ text: 'look', group: { name: 'AZ - BB - CD' } });
    expect(Buffer.from(await receive(bob, bob.messages[0]!)).equals(Buffer.from(bytes))).toBe(true);
    expect(Buffer.from(await receive(carol, carol.messages[0]!)).equals(Buffer.from(bytes))).toBe(true);
  });

  it('stays for the one still waiting, and is deleted after the last; nobody who has it can have it again', async () => {
    const { alice, bob, carol } = await created();
    await carol.client.close();
    await new Promise((r) => setTimeout(r, 250));
    const { attachment } = await sendFileToGroup(alice.client, await refOf(alice), { bytes: picture(5_000), name: 'a.png' });
    await expect.poll(() => bob.messages.length).toBe(1);

    await receive(bob, bob.messages[0]!); // downloaded, verified, acknowledged
    expect(stored()).toEqual([attachment.id]); // carol still waits for it
    await expect(bob.client.downloadLink(attachment.id)).rejects.toMatchObject({ code: 'file_invalid' }); // not again

    await connectAgain(carol);
    await expect.poll(() => carol.messages.length).toBe(1);
    await receive(carol, carol.messages[0]!);
    expect(stored()).toEqual([]); // after the last
  });

  it('is for the members only: a contact of the sender who is not in the group has no grant', async () => {
    const { alice, bob } = await created();
    const outsider = await person('EF');
    meet(alice, outsider);
    const { attachment } = await sendFileToGroup(alice.client, await refOf(alice), { bytes: picture(2_000) });
    await expect.poll(() => bob.messages.length).toBe(1);

    await expect(outsider.client.downloadLink(attachment.id)).rejects.toBeInstanceOf(ServerError);
    await expect(outsider.client.downloadLink(attachment.id)).rejects.toMatchObject({ code: 'file_invalid' });
  });

  it('does not wait on a member the backend does not have as a contact: the others get it, and it says who did not', async () => {
    const { alice, bob, carol } = await created();
    // The backend has lost alice and carol (D28: "a backend that lacks a contact"); both devices still have each other.
    await server.store.removeContact(alice.identity.deviceId, carol.identity.deviceId);

    const { attachment, receipt } = await sendFileToGroup(alice.client, await refOf(alice), { bytes: picture(3_000), name: 'b.png' });

    expect(receipt.sent.map((s) => s.to.name)).toEqual(['BB']);
    expect(receipt.failed).toEqual([{ to: expect.objectContaining({ name: 'CD' }), reason: 'not_a_contact' }]);
    await expect.poll(() => bob.messages.length).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(carol.messages).toEqual([]); // not sent the key
    await expect(carol.client.downloadLink(attachment.id)).rejects.toMatchObject({ code: 'file_invalid' });
    // The file is for bob alone: gone when he has it.
    await receive(bob, bob.messages[0]!);
    expect(stored()).toEqual([]);
  });

  it('does not go to someone who left the group', async () => {
    const { alice, bob, carol } = await created();
    await carol.client.leaveGroup(await refOf(carol));
    await expect.poll(async () => (await alice.client.establishedGroups())[0]!.members.length).toBe(1);

    const { receipt } = await sendFileToGroup(alice.client, await refOf(alice), { bytes: picture(1_000) });

    expect(receipt.sent.map((s) => s.to.name)).toEqual(['BB']);
    await expect.poll(() => bob.messages.length).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(carol.messages).toEqual([]);
  });

  it('is refused for a group this device is not in, or one it is alone in', async () => {
    const { alice } = await created();
    await expect(sendFileToGroup(alice.client, 'Z'.repeat(43), { bytes: picture(10) })).rejects.toBeInstanceOf(GroupRefused);
    expect(stored()).toEqual([]); // nothing was uploaded
  });
});
