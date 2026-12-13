// `cli group-create` and the invitation in `cli chat`, as processes (design/DECISIONS.md
// D28). Slow — a process each — so only what nothing else shows: the command line, what
// is printed, and the whole path from a profile on disk to a profile on disk.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { Profiles } from '../src/profile';

const ROOT = resolve(__dirname, '../..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const MAIN = join(ROOT, 'cli', 'src', 'main.ts');
const SLOW = 60_000;

let server: LocalServer;
let dir: string;
let profiles: Profiles;
const children: Array<ReturnType<typeof spawn>> = [];

beforeAll(() => init());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-group-command-'));
  profiles = new Profiles(join(dir, '.tc'));
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: join(dir, 'server') });
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A profile on disk called `name`, with `initials`. */
function profile(name: string, initials: string): Identity {
  const identity = generateIdentity();
  profiles.create(name, identity, { initials: initials as never });
  return identity;
}

/** Met in person: in both profiles, and on the server. */
async function meet(a: string, aId: Identity, aLabel: string, b: string, bId: Identity, bLabel: string) {
  await profiles.contactBook(a).put({ deviceId: bId.deviceId, initials: bLabel as never, label: bLabel });
  await profiles.contactBook(b).put({ deviceId: aId.deviceId, initials: aLabel as never, label: aLabel });
  server.store.addContact(aId.deviceId, bId.deviceId);
}

function run(...args: string[]) {
  const child = spawn(TSX, [MAIN, ...args], { cwd: dir, env: { ...process.env, TC_URL: server.url } });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  return {
    exited,
    output: () => out,
    errors: () => err,
    until: (pattern: RegExp) => expect.poll(() => out, { timeout: SLOW - 10_000, interval: 50 }).toMatch(pattern),
    type: (line: string) => child.stdin.write(`${line}\n`),
    quit: () => {
      child.stdin.end();
      return exited;
    },
  };
}

describe('cli group-create (D28)', () => {
  it('sends each person an invitation, and says what it does not know', { timeout: SLOW }, async () => {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');

    const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');

    expect(await create.exited).toBe(0);
    expect(create.output()).toMatch(/group "AZ - BB - CD" proposed, id [\w-]{22}\n/);
    expect(create.output()).toContain('invitation sent to BB and CD');
    expect(create.output()).toContain('the server was not asked, and knows nothing of the group');
    expect([...server.store.messages.values()].map((m) => m.to).sort()).toEqual(
      [bob.deviceId, carol.deviceId].sort(),
    );
  });

  it('shows in each invitee\'s chat, joinable only if they know everyone', { timeout: SLOW }, async () => {
    // Alice has met all three, and Bob and Carol have met each other: Erin has met only
    // Alice, and Bob and Carol have not met Erin.
    const [alice, bob, carol, erin] = [
      profile('alice', 'AZ'),
      profile('bob', 'BB'),
      profile('carol', 'CD'),
      profile('erin', 'EF'),
    ];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    await meet('alice', alice, 'AZ', 'erin', erin, 'EF');
    await meet('bob', bob, 'BB', 'carol', carol, 'CD');

    const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD', '--to', 'EF');
    expect(await create.exited).toBe(0);
    expect(create.output()).toContain('group "AZ - BB - CD - EF" proposed');

    // Each sees the name as far as it knows it: ? where it has not met them.
    const bobChat = run('chat', 'bob', '--to', 'AZ');
    await bobChat.until(/invites you to the group/);
    expect(bobChat.output()).toContain(
      '< AZ  invites you to the group "AZ - BB - CD - ?" — you cannot join: you have not met 1 person in it',
    );
    await bobChat.quit();

    const erinChat = run('chat', 'erin', '--to', 'AZ');
    await erinChat.until(/invites you to the group/);
    expect(erinChat.output()).toContain('the group "AZ - ? - ? - EF" — you cannot join: you have not met 2 people in it');
    await erinChat.quit();

    // the invitations were handed to the chats, so the server let go of them (D9)
    // Carol's invitation, not fetched yet — and the answers of Bob and Erin, which wait for
    // Alice: nobody of hers is listening
    const to = (identity: Identity) => [...server.store.messages.values()].filter((m) => m.to === identity.deviceId);
    await expect.poll(() => [to(carol).length, to(alice).length]).toEqual([1, 2]);

    const carolChat = run('chat', 'carol', '--to', 'AZ');
    await carolChat.until(/invites you to the group/);
    expect(carolChat.output()).toContain('the group "AZ - BB - CD - ?" — you cannot join: you have not met 1 person in it'); // Erin
    await carolChat.quit();
  });

  it('is pending until an invitee says it cannot join; then it cannot be created, and stays so', { timeout: SLOW }, async () => {
    // Alice has met both; Bob and Carol have not met each other.
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    expect(await run('group-create', 'alice', '--to', 'BB', '--to', 'CD').exited).toBe(0);

    const before = run('groups', 'alice');
    expect(await before.exited).toBe(0);
    expect(before.output()).toContain('alice (AZ) — 1 group proposed');
    expect(before.output()).toMatch(/AZ - BB - CD {2}pending {2}asked BB and CD; seen by nobody yet; joined: nobody yet {2}id [\w-]{22}/);
    expect(before.output()).not.toContain('cannot be created');

    // Each invitee's own chat works it out, and tells alice by itself.
    const bobChat = run('chat', 'bob', '--to', 'AZ');
    await bobChat.until(/AZ is told that you cannot join/);
    await bobChat.quit();
    const carolChat = run('chat', 'carol', '--to', 'AZ');
    await carolChat.until(/AZ is told that you cannot join/);
    await carolChat.quit();

    const after = run('groups', 'alice');
    expect(await after.exited).toBe(0);
    expect(after.output()).toContain('> group "AZ - BB - CD" cannot be created: BB has not met everyone in it');
    expect(after.output()).toContain('> group "AZ - BB - CD" cannot be created: CD has not met everyone in it');
    expect(after.output()).toMatch(/AZ - BB - CD {2}cannot be created {2}BB and CD have not met everyone in it {2}id [\w-]{22}/);
    // said once: the answers are gone from the server, and the state is kept
    const again = run('groups', 'alice');
    expect(await again.exited).toBe(0);
    expect(again.output()).not.toContain('> group');
    expect(again.output()).toContain('cannot be created  BB and CD have not met everyone in it');
    expect([...server.store.messages.values()]).toEqual([]);
  });

  it('is told live in a chat, too', { timeout: SLOW }, async () => {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    const aliceChat = run('chat', 'alice', '--to', 'BB');
    await aliceChat.until(/connected — type a message/);

    expect(await run('group-create', 'alice', '--to', 'BB', '--to', 'CD').exited).toBe(0);
    const bobChat = run('chat', 'bob', '--to', 'AZ');
    await bobChat.until(/AZ is told that you cannot join/);

    await aliceChat.until(/> group "AZ - BB - CD" cannot be created: BB has not met everyone in it/);
    await aliceChat.quit();
    await bobChat.quit();
  });

  it('a group whose members have all met is joinable', { timeout: SLOW }, async () => {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    await meet('bob', bob, 'BB', 'carol', carol, 'CD');

    expect(await run('group-create', 'alice', '--to', 'BB', '--to', 'CD').exited).toBe(0);

    const chat = run('chat', 'bob', '--to', 'AZ');
    await chat.until(/you know everyone in it/);
    expect(chat.output()).toContain('< AZ  invites you to the group "AZ - BB - CD" — you know everyone in it');
    await chat.quit();
  });

  describe('the invitation seen (D28)', () => {
    /** Alice has met Bob and Carol, who have met each other: nobody can say they cannot join. */
    async function everyoneKnowsEveryone() {
      const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
      await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
      await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
      await meet('bob', bob, 'BB', 'carol', carol, 'CD');
      expect(await run('group-create', 'alice', '--to', 'BB', '--to', 'CD').exited).toBe(0);
    }

    it('is said with "> seen", and the creator then sees who', { timeout: SLOW }, async () => {
      await everyoneKnowsEveryone();
      const chat = run('chat', 'bob', '--to', 'AZ');
      await chat.until(/you know everyone in it/);
      chat.type('> seen');
      await chat.until(/> seen: told them 1 group invitation seen/);
      await chat.quit();

      const groups = run('groups', 'alice');
      expect(await groups.exited).toBe(0);
      expect(groups.output()).toContain('> BB has seen the invitation to the group "AZ - BB - CD"');
      expect(groups.output()).toContain('asked BB and CD; seen by BB; joined: nobody yet');
      const again = run('groups', 'alice'); // said once; the table keeps it
      expect(await again.exited).toBe(0);
      expect(again.output()).not.toContain('> BB has seen');
      expect(again.output()).toContain('seen by BB;');
    });

    it('is never said without it — not even when the chat closes', { timeout: SLOW }, async () => {
      await everyoneKnowsEveryone();
      const chat = run('chat', 'bob', '--to', 'AZ');
      await chat.until(/you know everyone in it/);
      expect(await chat.quit()).toBe(0);

      const groups = run('groups', 'alice');
      expect(await groups.exited).toBe(0);
      expect(groups.output()).not.toContain('has seen');
      expect(groups.output()).toContain('seen by nobody yet');
    });

    it('is said by itself with --with-receipt', { timeout: SLOW }, async () => {
      await everyoneKnowsEveryone();
      const chat = run('chat', 'carol', '--to', 'AZ', '--with-receipt');
      await chat.until(/you know everyone in it/);
      await chat.quit();

      const groups = run('groups', 'alice');
      expect(await groups.exited).toBe(0);
      expect(groups.output()).toContain('> CD has seen the invitation to the group "AZ - BB - CD"');
      expect(groups.output()).toContain('seen by CD;');
    });

    it('is told live in the creator\'s chat', { timeout: SLOW }, async () => {
      const aliceChat = (async () => {
        const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
        await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
        await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
        await meet('bob', bob, 'BB', 'carol', carol, 'CD');
        const chat = run('chat', 'alice', '--to', 'BB');
        await chat.until(/connected — type a message/);
        return chat;
      })();
      const alice = await aliceChat;
      expect(await run('group-create', 'alice', '--to', 'BB', '--to', 'CD').exited).toBe(0);
      const bob = run('chat', 'bob', '--to', 'AZ');
      await bob.until(/you know everyone in it/);
      bob.type('> seen');

      await alice.until(/> BB has seen the invitation to the group "AZ - BB - CD"/);
      await alice.quit();
      await bob.quit();
    });
  });

  it('refuses someone who is not a contact, and sends nothing', { timeout: SLOW }, async () => {
    const [alice, bob] = [profile('alice', 'AZ'), profile('bob', 'BB')];
    profile('carol', 'CD');
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');

    const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');

    expect(await create.exited).toBe(1);
    expect(create.errors()).toContain('alice has no contact called "CD"');
    expect(server.store.messages.size).toBe(0);
  });

  it('needs two people to invite at least: a group is three, you included', { timeout: SLOW }, async () => {
    const [alice, bob] = [profile('alice', 'AZ'), profile('bob', 'BB')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');

    const none = run('group-create', 'alice');
    expect(await none.exited).toBe(1);
    expect(none.errors()).toContain('usage:');
    const one = run('group-create', 'alice', '--to', 'BB');
    expect(await one.exited).toBe(1);
    expect(one.errors()).toContain('no group: a group is at least 3 people, you included: invite at least 2');
    const twice = run('group-create', 'alice', '--to', 'BB', '--to', 'BB'); // the same person is asked once
    expect(await twice.exited).toBe(1);
    expect(twice.errors()).toContain('invite at least 2');
    expect(server.store.messages.size).toBe(0);
  });

  it('has no name to give: one typed is refused', { timeout: SLOW }, async () => {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');

    const named = run('group-create', 'alice', 'Tennis', '--to', 'BB', '--to', 'CD');
    expect(await named.exited).toBe(1);
    expect(named.errors()).toContain('Unexpected argument');
    expect(server.store.messages.size).toBe(0);
  });

  it('needs your own initials: they are one of the names in the group\'s name', { timeout: SLOW }, async () => {
    profiles.create('alice', generateIdentity()); // no initials
    const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');
    expect(await create.exited).toBe(1);
    expect(create.errors()).toContain('"alice" has no initials yet');
    expect(server.store.messages.size).toBe(0);
  });

  it('names the group by the nicknames its creator gave, and each member by its own', { timeout: SLOW }, async () => {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    await meet('bob', bob, 'BB', 'carol', carol, 'CD');
    expect(await run('alias', 'alice', 'BB', 'Bobby').exited).toBe(0);
    expect(await run('alias', 'bob', 'AZ', 'Coach').exited).toBe(0);

    const create = run('group-create', 'alice', '--to', 'Bobby', '--to', 'CD');
    expect(await create.exited).toBe(0);
    expect(create.output()).toContain('group "AZ - Bobby - CD" proposed');

    const chat = run('chat', 'bob', '--to', 'Coach');
    await chat.until(/invites you to the group/);
    expect(chat.output()).toContain('< Coach  invites you to the group "Coach - BB - CD" — you know everyone in it');
    await chat.quit();
  });

  describe('joining and declining (D28)', () => {
    /** Alice, bob and carol have all met: a group that can be created. */
    async function allMet() {
      const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
      await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
      await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
      await meet('bob', bob, 'BB', 'carol', carol, 'CD');
      const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');
      expect(await create.exited).toBe(0);
      return { id: create.output().match(/id ([\w-]{22})/)![1]!, alice, bob, carol };
    }

    it('is shown in the chat with how to answer, listed, joined, and created when everyone has', { timeout: SLOW }, async () => {
      const { id } = await allMet();

      const chat = run('chat', 'bob', '--to', 'AZ');
      await chat.until(/you know everyone in it/);
      expect(chat.output()).toContain(`npm run cli -- join bob ${id.slice(0, 8)}      or      npm run cli -- decline bob ${id.slice(0, 8)}`);
      await chat.quit();

      // kept on bob's profile, though the server let go of it: he can come back to it
      const held = run('invitations', 'bob');
      expect(await held.exited).toBe(0);
      expect(held.output()).toContain('bob (BB) — 1 group invitation');
      expect(held.output()).toMatch(/AZ - BB - CD {2}to answer {2}from AZ: npm run cli -- join bob /);

      const join = run('join', 'bob', id.slice(0, 6));
      expect(await join.exited).toBe(0);
      expect(join.output()).toContain('you joined the group "AZ - BB - CD"');

      const middle = run('groups', 'alice');
      expect(await middle.exited).toBe(0);
      expect(middle.output()).toContain('> BB has joined the group "AZ - BB - CD"');
      expect(middle.output()).toMatch(/pending {2}asked BB and CD; seen by nobody yet; joined: BB/);
      expect(middle.output()).toContain('alice is in 0 groups');

      expect(await run('join', 'carol', id).exited).toBe(0); // the whole id is fine too
      const end = run('groups', 'alice');
      expect(await end.exited).toBe(0);
      expect(end.output()).toContain('> CD has joined the group "AZ - BB - CD"');
      expect(end.output()).toContain('> group "AZ - BB - CD" is created: everyone joined');
      expect(end.output()).toMatch(/created {2}everyone joined: BB and CD/);
      expect(end.output()).toContain('alice is in 1 group');
      expect(end.output()).toMatch(/ {2}AZ - BB - CD {2}id /);

      // the members are told by the creator, and find it when they look
      const bob = run('invitations', 'bob');
      expect(await bob.exited).toBe(0);
      expect(bob.output()).toContain('> group "AZ - BB - CD" is created: everyone joined — you are in it');
      expect(bob.output()).toMatch(/created {2}from AZ: you are in it/);
      const bobGroups = run('groups', 'bob');
      expect(await bobGroups.exited).toBe(0);
      expect(bobGroups.output()).toContain('bob is in 1 group');
      expect(bobGroups.output()).toMatch(/ {2}AZ - BB - CD {2}id /);
      const carolGroups = run('groups', 'carol');
      expect(await carolGroups.exited).toBe(0);
      expect(carolGroups.output()).toContain('carol is in 1 group');
    });

    it('one who declines: the group cannot be created, and the one who joined is told', { timeout: SLOW }, async () => {
      const { id } = await allMet();
      // the invitations are shown, as any command would
      for (const who of ['bob', 'carol']) {
        const held = run('invitations', who);
        expect(await held.exited).toBe(0);
      }
      expect(await run('join', 'carol', id).exited).toBe(0);

      const decline = run('decline', 'bob', id);
      expect(await decline.exited).toBe(0);
      expect(decline.output()).toContain('you declined the group "AZ - BB - CD"');

      const groups = run('groups', 'alice');
      expect(await groups.exited).toBe(0);
      expect(groups.output()).toContain('> CD has joined the group "AZ - BB - CD"');
      expect(groups.output()).toContain('> BB declined the group "AZ - BB - CD": it cannot be created');
      expect(groups.output()).toMatch(/cannot be created {2}BB declined/);
      expect(groups.output()).toContain('alice is in 0 groups');

      const carol = run('invitations', 'carol');
      expect(await carol.exited).toBe(0);
      expect(carol.output()).toContain('> group "AZ - BB - CD" cannot be created: AZ says so');
      expect(carol.output()).toMatch(/cancelled {2}from AZ: it could not be created/);
      const bob = run('invitations', 'bob');
      expect(await bob.exited).toBe(0);
      expect(bob.output()).toMatch(/declined {2}from AZ: you said no/); // and nothing else said to him
      expect(bob.output()).not.toContain('cannot be created: AZ says so');
    });

    it('refuses what cannot be answered, saying why', { timeout: SLOW }, async () => {
      const { id } = await allMet();
      expect(await run('invitations', 'bob').exited).toBe(0);

      const none = run('join', 'bob', 'zzzzzzzz');
      expect(await none.exited).toBe(1);
      expect(none.errors()).toContain('holds no invitation starting "zzzzzzzz"');
      const short = run('join', 'bob', id.slice(0, 3));
      expect(await short.exited).toBe(1);
      expect(short.errors()).toContain('4 letters at least');

      expect(await run('join', 'bob', id.slice(0, 8)).exited).toBe(0);
      const twice = run('join', 'bob', id.slice(0, 8));
      expect(await twice.exited).toBe(1);
      expect(twice.errors()).toContain('not joined: that invitation is not waiting for an answer: it is joined');
      const change = run('decline', 'bob', id.slice(0, 8));
      expect(await change.exited).toBe(1);
      expect(change.errors()).toContain('not declined');
    });

    it('cannot join what its device found it cannot: it has not met everyone', { timeout: SLOW }, async () => {
      const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
      await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
      await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
      const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');
      expect(await create.exited).toBe(0);
      const id = create.output().match(/id ([\w-]{22})/)![1]!;
      expect(await run('invitations', 'bob').exited).toBe(0);

      const join = run('join', 'bob', id.slice(0, 8));

      expect(await join.exited).toBe(1);
      expect(join.errors()).toContain('it is cannot join');
      const held = run('invitations', 'bob');
      expect(await held.exited).toBe(0);
      expect(held.output()).toMatch(/cannot join {2}from AZ: you have not met everyone in it; AZ was told/);
    });
  });

  describe('removing a contact you share a group with (D28)', () => {
    /** A group of alice, bob and carol, created: everyone joined, and knows it. */
    async function created() {
      const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
      await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
      await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
      await meet('bob', bob, 'BB', 'carol', carol, 'CD');
      const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');
      expect(await create.exited).toBe(0);
      const id = create.output().match(/id ([\w-]{22})/)![1]!;
      for (const who of ['bob', 'carol']) {
        expect(await run('invitations', who).exited).toBe(0);
        expect(await run('join', who, id).exited).toBe(0);
      }
      expect(await run('groups', 'alice').exited).toBe(0); // alice hears it, and tells them
      for (const who of ['bob', 'carol']) expect(await run('invitations', who).exited).toBe(0);
      return id;
    }

    it('the creator removes a member: the member is taken out, quietly, the creator stays, the others are told', { timeout: SLOW }, async () => {
      await created();

      const removal = run('remove', 'alice', 'CD');
      expect(await removal.exited).toBe(0);
      expect(removal.output()).toContain('CD is out of the group "AZ - BB - CD": you made it, so you stay');

      const alice = run('groups', 'alice');
      expect(await alice.exited).toBe(0);
      expect(alice.output()).toContain('alice is in 1 group');
      expect(alice.output()).toMatch(/ {2}AZ - BB {2}id /);
      const bob = run('groups', 'bob');
      expect(await bob.exited).toBe(0);
      expect(bob.output()).toContain('> CD was taken out of the group "AZ - BB" by AZ');
      expect(bob.output()).toMatch(/ {2}AZ - BB {2}id /);
      const carol = run('groups', 'carol'); // told nothing: the group is gone from her list
      expect(await carol.exited).toBe(0);
      expect(carol.output()).toContain('carol is in 0 groups');
      expect(carol.output()).not.toContain('taken out');
    });

    it('a member removes another: the one who removes leaves, and the others are told', { timeout: SLOW }, async () => {
      await created();

      const removal = run('remove', 'bob', 'CD');
      expect(await removal.exited).toBe(0);
      expect(removal.output()).toContain('you left the group "AZ - BB - CD": you removed someone in it, and did not make it');

      const alice = run('groups', 'alice');
      expect(await alice.exited).toBe(0);
      expect(alice.output()).toContain('> BB left the group "AZ - CD"');
      expect(alice.output()).toContain('alice is in 1 group');
      const bob = run('groups', 'bob');
      expect(await bob.exited).toBe(0);
      expect(bob.output()).toContain('bob is in 0 groups');
      const carol = run('groups', 'carol'); // removed, and still in it, with the creator
      expect(await carol.exited).toBe(0);
      expect(carol.output()).toContain('carol is in 1 group');
      expect(carol.output()).toMatch(/ {2}AZ - CD {2}id /);
    });
  });
});
