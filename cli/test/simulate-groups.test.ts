// The groups simulation, run for real (design/DECISIONS.md D28): ten profiles in a
// temporary directory, proposing groups through a local server — with its store in memory,
// and with the DynamoDB store the Lambdas use, talking to the stand-in client. Every check
// it makes must hold; and what it leaves behind — the profiles, what waits on the server —
// must be a world one can open as any of the ten.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init } from 'tc-crypto';
import { TcClient, type GroupInvitation } from 'tc-client';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { DynamoStore } from '../../ws-backend/lambdas/src/adapters/dynamodb-store';
import type { ContactStore, Store } from '../../ws-backend/lambdas/src/core/ports';
import { FakeDynamoDB } from '../../ws-backend/lambdas/test/fake-dynamodb';
import { Profiles } from '../src/profile';
import { simulateGroups, type GroupsResult } from '../src/simulate-groups';

const backends: Array<[string, () => (Store & ContactStore) | undefined]> = [
  ['in memory', () => undefined],
  ['on DynamoDB (stand-in client)', () => new DynamoStore('table', new FakeDynamoDB(25))],
];

describe.each(backends)('npm run simulate-groups, with the server %s', (_name, store) => {
  let server: LocalServer<Store & ContactStore>;
  let dir: string;
  let profiles: Profiles;
  let result: GroupsResult;
  const lines: string[] = [];
  /** The lines of one scene, from its heading to the next. */
  const scene = (n: number) => {
    const start = lines.findIndex((l) => l.startsWith(`\n— ${n}.`));
    const end = lines.findIndex((l, i) => i > start && (l.startsWith('\n— ') || l.startsWith('\nevery group proposed')));
    return lines.slice(start, end === -1 ? undefined : end);
  };

  beforeAll(async () => {
    await init();
    dir = mkdtempSync(join(tmpdir(), 'tc-simulation-groups-'));
    server = await startLocalServer(0, '127.0.0.1', { store: store(), filesRoot: join(dir, 'files') });
    profiles = new Profiles(join(dir, '.tc'));
    result = await simulateGroups({ url: server.url, profiles, log: (line) => lines.push(line) });
  }, 180_000);

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds nothing wrong: every check it makes holds', () => {
    expect(result.problems).toEqual([]);
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(result.checks.length).toBeGreaterThan(70);
    expect(lines).toContain('every group is as it must be');
  });

  it('plays every scene, in order', () => {
    const headings = lines.filter((l) => /^\n— \d+\./.test(l)).map((l) => Number(l.match(/\d+/)![0]));
    expect(headings).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
  });

  it('shares a file with a group once: one key for all, one upload, each member has it, and the file is gone after the last', () => {
    const text = scene(25).join('\n');
    expect(text).toContain('encrypted once, with one key for all of them');
    expect(text).toContain('uploaded once;');
    expect(text).toContain('the key is in a message to each, encrypted for each');
    // each member saved it, intact, by the key in its own message
    expect(text).toMatch(/\[bob\] +saved received\/bob\/plan\.txt/);
    expect(text).toMatch(/\[carol\] +saved received\/carol\/plan\.txt/);
    // the sender hears, member by member
    expect(text).toMatch(/\[alice\] > Bobby has \[file: plan\.txt\]/);
    expect(text).toMatch(/\[alice\] > CD has \[file: plan\.txt\]/);
    // and what must not happen does not: a second link, an outsider, someone who left
    expect(text).toContain('✓ bob is refused a second link');
    expect(text).toContain('✓ erin is refused');
    expect(text).toContain('✓ carol, who left, was sent no key');
  });

  it('names a group by its members: no name is ever chosen', () => {
    expect(scene(1).join('\n')).toContain('group "AZ - BB - CD" proposed');
    // erin and carol have not met: each sees the other as ?
    expect(scene(5).join('\n')).toContain('the group "AZ - EF - ?" — you cannot join');
    expect(scene(5).join('\n')).toContain('the group "AZ - ? - CD" — you cannot join');
  });

  it('says "cannot be created" to the creator — and only for those concerned', () => {
    const told = scene(6).filter((l) => l.includes('[alice] > group')).map((l) => l.match(/: (\w+) has not met/)![1]);
    expect(told.sort()).toEqual(['CD', 'EF']); // bob knew everyone and said nothing
  });

  it('plays the happy path to the end: everyone joins, and the group is created for each of the four', () => {
    const happy = result.notes.find((n) => n.tag === 'happy path')!;
    expect(happy).toMatchObject({ state: 'created', invited: ['bob', 'beth', 'carol'], joined: ['bob', 'beth', 'carol'], seen: ['bob', 'beth', 'carol'], cannotJoin: [] });
    const text = scene(3).join('\n');
    expect(text).toContain('group "AZ - BB - BB2 - CD" proposed');
    for (const who of ['BB', 'BB2', 'CD']) expect(text).toContain(`[alice] > ${who} has joined the group "AZ - BB - BB2 - CD"`);
    expect(text).toContain('[alice] > group "AZ - BB - BB2 - CD" is created: everyone joined');
    for (const who of ['bob', 'beth', 'carol']) expect(text).toContain(`[${who}] > group "`);
    expect(text).toContain('alice is in 1 group');
    expect(lines.join('\n')).toContain('◄ the happy path');
    expect(lines.join('\n')).toMatch(/\d+ of \d+ groups were created: everyone who was invited joined, and each has the group/);
  });

  it('plays the ways a group ends without being created: a decline, a "cannot join", a refused invitation, a contact removed', () => {
    expect(scene(4).join('\n')).toContain('[dave] you declined the group');
    expect(scene(4).join('\n')).toContain('[alice] > DE declined the group');
    expect(scene(4).join('\n')).toContain('cannot be created: AZ says so');
    expect(scene(15).join('\n')).toContain('not sent to IJ');
    expect(scene(21).join('\n')).toContain('cannot be created: AZ says so');
  });

  it('creates a group whoever is away: an invitee who joins when back, a creator who hears the last join late, an app closed meanwhile', () => {
    for (const n of [9, 11, 13]) {
      expect(scene(n).filter((l) => l.includes('✓')).length).toBeGreaterThan(0);
      expect(scene(n).join('\n')).not.toContain('PROBLEM');
    }
    expect(result.notes.filter((n) => n.state === 'created').length).toBeGreaterThanOrEqual(4);
  });

  it('plays the rule for a contact removed in a group: the one who removes leaves — unless they made it', () => {
    const text = scene(22).join('\n');
    // a member removes a member: they leave, the creator is told
    expect(text).toContain('you left the group "Coach - BB - EF": you removed someone in it, and did not make it');
    expect(text).toContain('[alice] > Bobby left the group "AZ - EF"');
    // the creator removes a member: the member is taken out, quietly, and the others are told
    expect(text).toContain('GH is out of the group "AZ - GH - CD": you made it, so you stay');
    expect(text).toContain('[carol] > GH was taken out of the group "AZ - CD" by AZ');
    expect(text).not.toMatch(/\[gina\] > .*taken out/);
    // and a group already created, whose member the creator removed in the scene before
    expect(scene(21).join('\n')).toContain('[bob] > DE was taken out of the group');
  });

  it('gives each group its expected state in the end', () => {
    const states = result.notes.map((n) => n.state);
    expect(states).toContain('pending');
    expect(states).toContain('cannot_be_created');
    expect(states).toContain('expired');
  });

  it('shows where a name is ambiguous — a finding, not a failure', () => {
    expect(scene(8).join('\n')).toContain('"Coach - BB - BB"');
    expect(scene(8).join('\n')).toContain('a finding');
  });

  it('leaves a world to open: bob, as himself, is shown the joinable invitation waiting for him', async () => {
    const invitations = await opening('bob');
    expect(invitations.map((i) => [i.name, i.joinable])).toEqual([['Coach - BB - BB - CD', true]]);
  });

  it('and one that can be finished: bob, beth and carol join it, and the group is created', async () => {
    const open = async (name: string) => {
      const client = new TcClient(profiles.load(name), server.url, profiles.contactBook(name), profiles.sentBook(name), profiles.proposalBook(name), profiles.invitationBook(name), profiles.groupBook(name));
      client.setOwnInitials(profiles.load(name).initials!);
      await client.connect();
      return client;
    };
    const alice = await open('alice');
    const heard: string[] = [];
    alice.onGroupStatus((_status, from, what) => heard.push(`${from.name} ${what}`));
    alice.onGroupResult(() => {});
    const before = (await alice.establishedGroups()).length;
    for (const name of ['bob', 'beth', 'carol']) {
      const client = await open(name);
      const [waiting] = (await client.invitations()).filter((i) => i.state === 'invited' && i.joinable).slice(-1);
      await client.join(waiting!.creator.deviceId, waiting!.groupId);
      await client.close();
    }
    await expect.poll(() => heard.filter((h) => h.endsWith('created'))).toHaveLength(1);
    expect((await alice.establishedGroups()).length).toBe(before + 1);
    await alice.close();
  });

  it('leaves erin one that she cannot join — and, opened, alice is told', async () => {
    const erin = await opening('erin');
    expect(erin.map((i) => [i.name, i.joinable, i.strangers])).toEqual([['AZ - EF - ?', false, 1]]);

    const alice = new TcClient(profiles.load('alice'), server.url, profiles.contactBook('alice'), profiles.sentBook('alice'), profiles.proposalBook('alice'));
    alice.setOwnInitials('AZ');
    const heard: string[] = [];
    alice.onGroupStatus((status, from, what) => heard.push(`${status.name} ${from.name} ${what}`));
    await alice.connect();
    await expect.poll(() => heard).toContain('AZ - EF - CD EF cannot_join');
    await alice.close();
    const last = (await profiles.proposalBook('alice').list()).at(-1)!;
    expect(last.failed).toBe(true);
  });

  /** `npm run cli -- chat <name>`, without the typing: the invitations it is shown. */
  async function opening(name: string): Promise<GroupInvitation[]> {
    const client = new TcClient(profiles.load(name), server.url, profiles.contactBook(name), profiles.sentBook(name), profiles.proposalBook(name));
    client.setOwnInitials(profiles.load(name).initials!);
    const shown: GroupInvitation[] = [];
    client.onGroupInvite((i) => shown.push(i));
    await client.connect();
    await client.syncContacts();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await client.close();
    return shown;
  }
});
