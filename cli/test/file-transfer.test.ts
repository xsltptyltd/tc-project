// `cli send-file` and the chat's receiving, on a real local server and real files: a file
// sent once to several, each receiving it into a folder of its own, then gone (D24).
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FileRejected, generateIdentity, init, type Identity } from 'tc-crypto';
import { MemoryContactBook, ServerError, TcClient, type IncomingMessage } from 'tc-client';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { freePath, receiveFile, safeFileName, sendFile, typeOf } from '../src/file-transfer';

let server: LocalServer;
let dir: string;
const clients: TcClient[] = [];

beforeAll(() => init());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-file-transfer-'));
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: join(dir, 'server') });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Connected devices, every one a contact of the first, on the server and in their books. */
async function people(count: number) {
  const all: Array<{ identity: Identity; client: TcClient; messages: IncomingMessage[] }> = [];
  const books = new Map<string, MemoryContactBook>();
  for (let i = 0; i < count; i++) {
    const identity = generateIdentity();
    books.set(identity.deviceId, new MemoryContactBook());
    const client = new TcClient(identity, server.url, books.get(identity.deviceId));
    const messages: IncomingMessage[] = [];
    client.onMessage((m) => messages.push(m));
    clients.push(client);
    all.push({ identity, client, messages });
  }
  const [first, ...others] = all;
  for (const other of others) {
    server.store.addContact(first!.identity.deviceId, other.identity.deviceId);
    await books.get(first!.identity.deviceId)!.put({ deviceId: other.identity.deviceId, initials: 'XX', label: 'XX' });
    await books.get(other.identity.deviceId)!.put({ deviceId: first!.identity.deviceId, initials: 'AZ', label: 'AZ' });
  }
  for (const p of all) await p.client.connect();
  return all;
}

/** Waits for a device's next message to arrive. */
async function arrived(person: { messages: IncomingMessage[] }): Promise<IncomingMessage> {
  for (let i = 0; i < 200 && person.messages.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  const message = person.messages.shift();
  if (!message) throw new Error('no message came');
  return message;
}

const stored = () => readdirSync(join(dir, 'server')).filter((name) => !name.startsWith('.'));
const photo = (length: number) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + 7) % 256));

describe('send-file, then receiving', () => {
  it('sends once to several, each receives and keeps it, and then it is gone from the server', async () => {
    const [alice, bob, carol] = await people(3);
    writeFileSync(join(dir, 'holiday.jpg'), photo(150_000));
    const { attachment, encryptedSize } = await sendFile(
      alice!.client,
      [bob!.identity.deviceId, carol!.identity.deviceId],
      join(dir, 'holiday.jpg'),
      'from the trip',
    );
    expect(attachment).toMatchObject({ name: 'holiday.jpg', type: 'image/jpeg', size: 150_000 });
    expect(stored()).toEqual([attachment.id]); // one upload for both
    expect(readFileSync(join(dir, 'server', attachment.id))).toHaveLength(encryptedSize);

    const forBob = await arrived(bob!);
    expect(forBob).toMatchObject({ text: 'from the trip', file: attachment });
    const bobs = await receiveFile(bob!.client, forBob, join(dir, 'bob'));
    expect(readFileSync(bobs.path).equals(photo(150_000))).toBe(true);
    expect(basename(bobs.path)).toBe('holiday.jpg');
    // Still there: Carol has not had it.
    expect(stored()).toEqual([attachment.id]);
    // Bob cannot have it again — and nothing more is written.
    await expect(receiveFile(bob!.client, forBob, join(dir, 'bob'))).rejects.toEqual(new ServerError('file_invalid'));
    expect(readdirSync(join(dir, 'bob'))).toEqual(['holiday.jpg']);

    const carols = await receiveFile(carol!.client, await arrived(carol!), join(dir, 'carol'));
    expect(readFileSync(carols.path).equals(photo(150_000))).toBe(true);
    expect(stored()).toEqual([]); // the last one: gone
  });

  it('keeps nothing, and does not say it has the file, when the file was altered on the server', async () => {
    const [alice, bob] = await people(2);
    writeFileSync(join(dir, 'a.pdf'), photo(5000));
    const { attachment } = await sendFile(alice!.client, [bob!.identity.deviceId], join(dir, 'a.pdf'));
    const onServer = join(dir, 'server', attachment.id);
    const bytes = readFileSync(onServer);
    bytes[2000]! ^= 1;
    writeFileSync(onServer, bytes);

    const message = await arrived(bob!);
    await expect(receiveFile(bob!.client, message, join(dir, 'bob'))).rejects.toBeInstanceOf(FileRejected);
    expect(readdirSync(join(dir, 'bob'))).toEqual([]);
    // Not acknowledged: Bob could still fetch it, were it repaired — the grant stands.
    expect((await bob!.client.downloadLink(attachment.id)).fileId).toBe(attachment.id);
  });

  it('saves a second file of the same name beside the first, never over it', async () => {
    const [alice, bob] = await people(2);
    for (const content of ['one', 'two']) {
      writeFileSync(join(dir, 'notes.txt'), content);
      await sendFile(alice!.client, [bob!.identity.deviceId], join(dir, 'notes.txt'));
      await receiveFile(bob!.client, await arrived(bob!), join(dir, 'bob'));
    }
    expect(readdirSync(join(dir, 'bob')).sort()).toEqual(['notes (2).txt', 'notes.txt']);
    expect(readFileSync(join(dir, 'bob', 'notes.txt'), 'utf8')).toBe('one');
    expect(readFileSync(join(dir, 'bob', 'notes (2).txt'), 'utf8')).toBe('two');
  });

  it('refuses a file that is not there, before uploading anything', async () => {
    const [alice, bob] = await people(2);
    await expect(sendFile(alice!.client, [bob!.identity.deviceId], join(dir, 'nope'))).rejects.toThrow('no such file');
    expect(stored()).toEqual([]);
  });
});

describe('the name a received file is saved under', () => {
  const id = 'abcdefgh'.padEnd(43, 'x');

  it('is the sender’s name for it, as a plain file name inside the folder — never a path', () => {
    for (const hostile of ['../../etc/passwd', '/etc/passwd', '..\\..\\win.ini', 'a/../../b', '.ssh/authorized_keys']) {
      const name = safeFileName(hostile, id);
      expect(name, hostile).not.toMatch(/[/\\]/);
      expect(name.startsWith('.'), hostile).toBe(false);
      expect(dirname(join('/received', name))).toBe('/received');
    }
    expect(safeFileName('holiday photo.jpg', id)).toBe('holiday photo.jpg');
  });

  it('is made up when there is none to use', () => {
    for (const empty of [undefined, '', '...', '   ']) expect(safeFileName(empty, id)).toBe('file-abcdefgh');
  });

  it('is kept short, with its extension', () => {
    const name = safeFileName(`${'a'.repeat(300)}.jpg`, id);
    expect(name).toHaveLength(120);
    expect(name.endsWith('.jpg')).toBe(true);
  });

  it('is numbered when taken', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tc-free-'));
    try {
      expect(await freePath(folder, 'a.txt')).toBe(join(folder, 'a.txt'));
      writeFileSync(join(folder, 'a.txt'), '');
      writeFileSync(join(folder, 'a (2).txt'), '');
      expect(await freePath(folder, 'a.txt')).toBe(join(folder, 'a (3).txt'));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('a file’s type', () => {
  it('is guessed from a few common extensions, and left out otherwise', () => {
    expect(typeOf('a.PNG')).toBe('image/png');
    expect(typeOf('b.pdf')).toBe('application/pdf');
    expect(typeOf('c.unknown')).toBeUndefined();
    expect(typeOf('noextension')).toBeUndefined();
  });
});
