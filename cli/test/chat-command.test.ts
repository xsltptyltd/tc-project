// `cli chat` itself, as a process: typed lines in, printed lines out (D26). Bob runs the
// CLI, with his profile on disk; Alice is a client in this test, printing what her chat
// would. Slow — a process each — so only what nothing else can show: the option, the
// command, and that what is never said to be seen is never said.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import { memorySentBook, MemoryContactBook, TcClient } from 'tc-client';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { ChatReceipts } from '../src/chat-receipts';
import { sendFile } from '../src/file-transfer';
import { Profiles } from '../src/profile';

const ROOT = resolve(__dirname, '../..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const MAIN = join(ROOT, 'cli', 'src', 'main.ts');
const SLOW = 60_000;

let server: LocalServer;
let dir: string;
const running: ChildProcessWithoutNullStreams[] = [];
const clients: TcClient[] = [];

beforeAll(() => init());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-chat-command-'));
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: join(dir, 'server') });
});
afterEach(async () => {
  for (const child of running.splice(0)) child.kill();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Alice in this test, Bob's profile on disk — contacts, AZ and BB to each other. */
async function aliceAndBob() {
  const bob: Identity = generateIdentity();
  const profiles = new Profiles(join(dir, '.tc'));
  profiles.create('bob', bob, { initials: 'BB' });
  const alice = generateIdentity();
  await profiles.contactBook('bob').put({ deviceId: alice.deviceId, initials: 'AZ', label: 'AZ' });
  server.store.addContact(alice.deviceId, bob.deviceId);
  const book = new MemoryContactBook();
  await book.put({ deviceId: bob.deviceId, initials: 'BB', label: 'BB' });
  const client = new TcClient(alice, server.url, book, memorySentBook());
  clients.push(client);
  const lines: string[] = [];
  const receipts = new ChatReceipts(client, (line) => lines.push(line));
  await client.connect();
  return { alice: { client, receipts, lines, identity: alice }, bob };
}

/** `cli chat bob --to AZ …`, started; `until` waits for a line printed. */
async function bobChats(...options: string[]) {
  const child = spawn(TSX, [MAIN, 'chat', 'bob', '--to', 'AZ', ...options], {
    cwd: dir,
    env: { ...process.env, TC_URL: server.url },
  });
  running.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  const until = (pattern: RegExp) => expect.poll(() => out, { timeout: SLOW - 10_000, interval: 50 }).toMatch(pattern);
  return {
    child,
    until,
    output: () => out,
    errors: () => err,
    type: (line: string) => child.stdin.write(`${line}\n`),
    /** ctrl-d, and the exit code. */
    async quit() {
      child.stdin.end();
      return exited;
    },
    exited,
  };
}

const waitingFor = (identity: Identity) =>
  [...server.store.messages.values()].filter((m) => m.to === identity.deviceId && m.expiresAt === undefined);
/** A round trip for alice: whatever was on its way to her has come. */
const settle = async (client: TcClient) => {
  await new Promise((r) => setTimeout(r, 200));
  await client.syncContacts();
};

describe('cli chat, as a process: when receipts are sent (D26)', () => {
  it('without --with-receipt, says nothing until told — and forgetting to, nothing at all', { timeout: SLOW }, async () => {
    const { alice, bob } = await aliceAndBob();
    const { messageId } = await alice.client.send(bob.deviceId, 'hello');
    alice.receipts.sent(messageId, { text: 'hello' });

    const chat = await bobChats();
    await chat.until(/receipts: type "> seen" to tell them/);
    await chat.until(/< AZ {2}hello/);
    await settle(alice.client);
    expect(alice.lines).toEqual([]);

    expect(await chat.quit()).toBe(0); // never typed "> seen"
    await settle(alice.client);
    expect(alice.lines).toEqual([]);
    expect(waitingFor(alice.identity)).toEqual([]);
  });

  it('without --with-receipt, "> seen" sends it, over the websocket, then', { timeout: SLOW }, async () => {
    const { alice, bob } = await aliceAndBob();
    const { messageId } = await alice.client.send(bob.deviceId, 'hello');
    alice.receipts.sent(messageId, { text: 'hello' });

    const chat = await bobChats();
    await chat.until(/< AZ {2}hello/);
    chat.type('> seen');
    await chat.until(/> seen: told them 1 message read/);
    await expect.poll(() => alice.lines).toEqual(['> read: "hello"']);

    chat.type('> seen'); // again: nothing new
    await chat.until(/> seen: nothing new to tell them/);
    expect(await chat.quit()).toBe(0);
    await settle(alice.client);
    expect(alice.lines).toEqual(['> read: "hello"']);
  });

  it('without --with-receipt, a file saved is said to be downloaded at "> seen"', { timeout: SLOW }, async () => {
    const { alice, bob } = await aliceAndBob();
    writeFileSync(join(dir, 'plan.png'), Buffer.alloc(3000, 7));
    const { attachment, messageIds } = await sendFile(alice.client, [bob.deviceId], join(dir, 'plan.png'));
    for (const id of messageIds) alice.receipts.sent(id, { file: attachment.name! });

    const chat = await bobChats();
    await chat.until(/saved \.tc\/received\/bob\/plan\.png/);
    await settle(alice.client);
    expect(alice.lines).toEqual([]);
    chat.type('> seen');
    await chat.until(/> seen: told them 1 message read, and 1 file downloaded/);
    await expect.poll(() => alice.lines).toEqual(['> read: [file: plan.png]', '> BB has [file: plan.png]']);
    expect(await chat.quit()).toBe(0);
  });

  it('with --with-receipt, says it by itself, as it prints and saves', { timeout: SLOW }, async () => {
    const { alice, bob } = await aliceAndBob();
    writeFileSync(join(dir, 'plan.png'), Buffer.alloc(3000, 7));
    const { messageId } = await alice.client.send(bob.deviceId, 'hello');
    alice.receipts.sent(messageId, { text: 'hello' });
    const { attachment, messageIds } = await sendFile(alice.client, [bob.deviceId], join(dir, 'plan.png'));
    for (const id of messageIds) alice.receipts.sent(id, { file: attachment.name! });

    const chat = await bobChats('--with-receipt');
    await chat.until(/receipts: what is printed here is said to be read/);
    await expect
      .poll(() => alice.lines, { timeout: SLOW - 10_000 })
      .toEqual(['> read: "hello"', '> read: [file: plan.png]', '> BB has [file: plan.png]']);
    expect(await chat.quit()).toBe(0);
  });

  it('refuses an option it does not know, saying how to use it', { timeout: SLOW }, async () => {
    await aliceAndBob();
    const chat = await bobChats('--with-receipts');
    expect(await chat.exited).toBe(1);
    expect(chat.errors()).toMatch(/--with-receipts/);
    expect(chat.errors()).toMatch(/--with-receipt\]/);
  });
});
