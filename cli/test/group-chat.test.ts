// Writing to a group, its nickname, leaving and deleting it, as processes (design/DECISIONS.md
// D29). Slow — a process each — so only what nothing else shows: the command line and what is
// printed, from a profile on disk to a profile on disk.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('a group that exists, from the command line (D29)', () => {
  /** AZ, BB and CD have all met, made a group and joined it; each has been online since. */
  async function created() {
    const [alice, bob, carol] = [profile('alice', 'AZ'), profile('bob', 'BB'), profile('carol', 'CD')];
    await meet('alice', alice, 'AZ', 'bob', bob, 'BB');
    await meet('alice', alice, 'AZ', 'carol', carol, 'CD');
    await meet('bob', bob, 'BB', 'carol', carol, 'CD');
    const create = run('group-create', 'alice', '--to', 'BB', '--to', 'CD');
    expect(await create.exited).toBe(0);
    const id = create.output().match(/id ([\w-]{22})/)![1]!;
    for (const who of ['bob', 'carol']) expect(await run('invitations', who).exited).toBe(0);
    expect(await run('join', 'bob', id).exited).toBe(0);
    expect(await run('join', 'carol', id).exited).toBe(0);
    expect(await run('groups', 'alice').exited).toBe(0); // created, and the members told
    for (const who of ['bob', 'carol']) expect(await run('groups', who).exited).toBe(0);
    return { id, alice, bob, carol };
  }

  it('checks the group once when it is created: each member says it holds the same', { timeout: SLOW * 2 }, async () => {
    await created();
    const alice = run('groups', 'alice');
    expect(await alice.exited).toBe(0);
    expect(alice.output()).toMatch(/> (BB|CD) holds the same group "AZ - BB - CD" as you/);
  });

  it('says something to a group: one message to each member, which shows the group', { timeout: SLOW * 2 }, async () => {
    const { id } = await created();
    const bobChat = run('chat', 'bob', '--to', 'AZ');
    await bobChat.until(/connected/);

    const send = run('group-send', 'alice', id.slice(0, 6), 'dinner', 'at', '8?');
    expect(await send.exited).toBe(0);
    expect(send.output()).toContain('> sent to BB and CD in "AZ - BB - CD"');

    await bobChat.until(/< AZ \[AZ - BB - CD\]  dinner at 8\?/);
    await bobChat.quit();
    const carolChat = run('chat', 'carol', '--to', 'AZ'); // was away: it waited for them
    await carolChat.until(/< AZ \[AZ - BB - CD\]  dinner at 8\?/);
    await carolChat.quit();
  });

  it('a nickname is the group\'s name on this device only, and needs no server', { timeout: SLOW * 2 }, async () => {
    const { id } = await created();
    await server.close(); // nothing to connect to: a nickname is local
    const named = run('group-nickname', 'bob', id.slice(0, 6), 'Climbing');
    expect(await named.exited).toBe(0);
    expect(named.output()).toContain('"AZ - BB - CD" is called "Climbing" here — on this device only; nobody else is told');

    server = await startLocalServer(0, '127.0.0.1', { filesRoot: join(dir, 'server') });
    const again = run('group-nickname', 'bob', 'Climbing'); // by its nickname
    expect(await again.exited).toBe(0);
    expect(again.output()).toContain('has no nickname any more');
  });

  it('a chat can write to a group, and switch with "> to" — the dropdown', { timeout: SLOW * 2 }, async () => {
    const { id } = await created();
    expect(await run('group-nickname', 'alice', id, 'Team').exited).toBe(0);

    const chat = run('chat', 'alice', '--group', 'Team');
    await chat.until(/writing to the group "Team"/);
    chat.type('hello team');
    await chat.until(/> sent to BB and CD in "Team"/);

    chat.type('> to BB');
    await chat.until(/> writing to BB /);
    chat.type('just you');
    await chat.until(/> sent\n/);
    chat.type('> to Team');
    await chat.until(/> writing to the group "Team"/);
    chat.type('> to nobody-like-that');
    await chat.until(/> no contact or group called "nobody-like-that": still writing to the group "Team"/);
    await chat.quit();

    const bobChat = run('chat', 'bob', '--to', 'AZ');
    await bobChat.until(/< AZ  just you/);
    expect(bobChat.output()).toContain('< AZ [AZ - BB - CD]  hello team'); // Bob has no nickname: the members' names
    expect(bobChat.output()).not.toContain('[Team]');
    await bobChat.quit();
  });

  it('a member leaves, the others are told; only the creator deletes, and it reaches everyone', { timeout: SLOW * 3 }, async () => {
    const { id } = await created();

    const leave = run('group-leave', 'bob', id);
    expect(await leave.exited).toBe(0);
    expect(leave.output()).toContain('you left the group "AZ - BB - CD"');
    const carol = run('chat', 'carol', '--to', 'AZ');
    await carol.until(/> BB left the group "AZ - CD"/);
    await carol.quit();

    const refused = run('group-delete', 'carol', id);
    expect(await refused.exited).toBe(1);
    expect(refused.errors()).toContain('only the person who made a group can delete it for everyone');

    const del = run('group-delete', 'alice', id);
    expect(await del.exited).toBe(0);
    expect(del.output()).toContain('you deleted the group "AZ - BB - CD"');
    const after = run('chat', 'carol', '--to', 'AZ');
    await after.until(/> the group "[^"]+" was deleted by AZ: you are out of it/);
    await after.quit();
    const groups = run('groups', 'carol');
    expect(await groups.exited).toBe(0);
    expect(groups.output()).toContain('carol is in 0 groups');
  });

  describe('a file shared with the group: one key for all, one upload', () => {
    const notes = () => {
      const path = join(dir, 'notes.txt');
      writeFileSync(path, 'the plan for saturday\n'.repeat(200));
      return path;
    };
    const onServer = () => (existsSync(join(dir, 'server')) ? readdirSync(join(dir, 'server')).filter((n) => !n.startsWith('.')) : []);

    it('group-send-file encrypts once and uploads once; each member gets the key and saves the same file', { timeout: SLOW * 3 }, async () => {
      const { id } = await created();
      const path = notes();
      const bobChat = run('chat', 'bob', '--to', 'AZ');
      await bobChat.until(/connected/);

      const send = run('group-send-file', 'alice', id.slice(0, 6), path, '--text', 'for saturday');
      expect(await send.exited).toBe(0);
      expect(send.output()).toContain('sent notes.txt (4400 bytes) to BB and CD in "AZ - BB - CD":');
      expect(send.output()).toContain('encrypted once, with one key for all of them');
      expect(send.output()).toContain('uploaded once;');
      expect(onServer()).toHaveLength(1); // one upload, however many members

      await bobChat.until(/saved \.tc\/received\/bob\/notes\.txt/);
      expect(bobChat.output()).toContain('< AZ [AZ - BB - CD]  [file: notes.txt, 4400 bytes]  for saturday');
      expect(readFileSync(join(dir, '.tc', 'received', 'bob', 'notes.txt'), 'utf8')).toBe(readFileSync(path, 'utf8'));
      await bobChat.quit();
      expect(onServer()).toHaveLength(1); // carol has not had it yet: it waits for her

      const carolChat = run('chat', 'carol', '--to', 'AZ');
      await carolChat.until(/saved \.tc\/received\/carol\/notes\.txt/);
      expect(readFileSync(join(dir, '.tc', 'received', 'carol', 'notes.txt'), 'utf8')).toBe(readFileSync(path, 'utf8'));
      await carolChat.quit();
      await expect.poll(onServer).toEqual([]); // after the last
    });

    it('"> file" in a chat with a group chosen does the same, and the sender hears who has it', { timeout: SLOW * 3 }, async () => {
      await created();
      const path = notes();
      const chat = run('chat', 'alice', '--group', 'AZ - BB - CD');
      await chat.until(/writing to the group/);
      chat.type(`> file ${path}`);
      await chat.until(/> sent notes\.txt \(4400 bytes\) to BB and CD in "AZ - BB - CD":/);
      expect(chat.output()).toContain('  encrypted once, with one key for all of them');

      // Bob has it, and says so (`> seen` tells the sender what was saved): alice is told, by name.
      const bobChat = run('chat', 'bob', '--to', 'AZ');
      await bobChat.until(/saved \.tc\/received\/bob\/notes\.txt/);
      bobChat.type('> seen');
      await chat.until(/> BB has \[file: notes\.txt\]/);
      await bobChat.quit();
      await chat.quit();
    });

    it('says so when the file does not exist, or the group is not one of yours', { timeout: SLOW }, async () => {
      await created();
      const missing = run('group-send-file', 'alice', 'AZ - BB - CD', join(dir, 'nothing.txt'));
      expect(await missing.exited).toBe(1);
      expect(missing.errors()).toContain('no such file');
      const nowhere = run('group-send-file', 'alice', 'Nowhere', notes());
      expect(await nowhere.exited).toBe(1);
      expect(nowhere.errors()).toContain('no group of yours is called "Nowhere"');
    });
  });

  it('names the groups that are not there', { timeout: SLOW }, async () => {
    await created();
    const send = run('group-send', 'alice', 'Nowhere', 'hi');
    expect(await send.exited).toBe(1);
    expect(send.errors()).toContain('no group of yours is called "Nowhere"');
  });
});
