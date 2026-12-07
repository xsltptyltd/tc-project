// Sending and receiving a file held in memory — what the phone app does — through the
// local server and its file links.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FileRejected, generateIdentity, init, type Identity } from 'tc-crypto';
import { FILE_DOWNLOAD_LINKS_MAX } from 'tc-protocol';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import {
  FILE_IN_MEMORY_MAX_BYTES,
  FileTransferError,
  MemoryContactBook,
  NotAContact,
  receiveFileBytes,
  safeFileName,
  sendFileBytes,
  ServerError,
  TcClient,
  type Fetch,
  type IncomingMessage,
} from '../src';

let server: LocalServer;
let root: string;
const clients: TcClient[] = [];
const books = new Map<string, MemoryContactBook>();
const bookOf = (identity: Identity) =>
  books.get(identity.deviceId) ?? books.set(identity.deviceId, new MemoryContactBook()).get(identity.deviceId)!;

async function connect(identity = generateIdentity()) {
  const client = new TcClient(identity, server.url, bookOf(identity));
  const received: IncomingMessage[] = [];
  client.onMessage((message) => received.push(message));
  clients.push(client);
  await client.connect();
  return { client, identity, received };
}

async function contacts(a: Identity, b: Identity) {
  server.store.addContact(a.deviceId, b.deviceId);
  await bookOf(a).put({ deviceId: b.deviceId, initials: 'BB', label: 'BB' });
  await bookOf(b).put({ deviceId: a.deviceId, initials: 'AZ', label: 'AZ' });
}

const photo = (length: number) => new Uint8Array(Array.from({ length }, (_, i) => (i * 7 + 3) % 256));
const stored = () => readdirSync(root).filter((name) => !name.startsWith('.'));

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; waited < 2000 && !condition(); waited += 5) await new Promise((r) => setTimeout(r, 5));
  if (!condition()) throw new Error('timed out');
}

beforeAll(() => init());
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
  books.clear();
  rmSync(root, { recursive: true, force: true });
});

async function world() {
  root = mkdtempSync(join(tmpdir(), 'tc-files-'));
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: root });
  const alice = await connect();
  const bob = await connect();
  await contacts(alice.identity, bob.identity);
  return { alice, bob };
}

describe('a file held in memory', () => {
  it('is sent in a message and comes back the same, and is then gone from the server', async () => {
    const { alice, bob } = await world();
    const bytes = photo(200_000); // several pieces

    const { attachment: sent } = await sendFileBytes(alice.client, [bob.identity.deviceId], { bytes, name: 'cat.png', type: 'image/png' }, 'look');
    expect(sent).toMatchObject({ size: 200_000, name: 'cat.png', type: 'image/png' });
    // What the server holds is not the file.
    expect(stored()).toEqual([sent.id]);
    expect(readFileSync(join(root, sent.id)).includes(Buffer.from(bytes.subarray(0, 64)))).toBe(false);

    await until(() => bob.received.length === 1);
    expect(bob.received[0]).toMatchObject({ text: 'look', file: sent });
    expect(await receiveFileBytes(bob.client, bob.received[0]!.file!)).toEqual(bytes);
    // Bob said he has it, and he was the only receiver: nothing is left.
    expect(stored()).toEqual([]);
    await expect(bob.client.downloadLink(sent.id)).rejects.toEqual(new ServerError('file_invalid'));
  });

  it('says which message carried it to each receiver: what their receipts name', async () => {
    const { alice, bob } = await world();
    const carol = await connect();
    await contacts(alice.identity, carol.identity);
    const downloaded: { from: string; ids: string[] }[] = [];
    alice.client.onDownloaded((receipt) => downloaded.push({ from: receipt.from, ids: receipt.files.map((f) => f.id) }));

    const { messageIds } = await sendFileBytes(alice.client, [bob.identity.deviceId, carol.identity.deviceId], { bytes: photo(500) });
    expect(messageIds).toHaveLength(2);
    await until(() => bob.received.length === 1 && carol.received.length === 1);
    expect(bob.received[0]!.id).toBe(messageIds[0]);
    expect(carol.received[0]!.id).toBe(messageIds[1]);

    // Carol has it, and says so: Alice hears of Carol's message, not Bob's.
    await receiveFileBytes(carol.client, carol.received[0]!.file!);
    await carol.client.markDownloaded(alice.identity.deviceId, [carol.received[0]!.id]);
    await until(() => downloaded.length === 1);
    expect(downloaded).toEqual([{ from: carol.identity.deviceId, ids: [messageIds[1]] }]);
  });

  it('can be empty', async () => {
    const { alice, bob } = await world();
    await sendFileBytes(alice.client, [bob.identity.deviceId], { bytes: new Uint8Array(0), name: 'empty.txt' });
    await until(() => bob.received.length === 1);
    expect(await receiveFileBytes(bob.client, bob.received[0]!.file!)).toEqual(new Uint8Array(0));
  });

  it('goes once to several: each gets it, and it is gone after the last', async () => {
    const { alice, bob } = await world();
    const carol = await connect();
    await contacts(alice.identity, carol.identity);
    const bytes = photo(5000);
    const { attachment: sent } = await sendFileBytes(alice.client, [bob.identity.deviceId, carol.identity.deviceId], { bytes });
    expect(stored()).toEqual([sent.id]);
    await until(() => bob.received.length === 1 && carol.received.length === 1);
    expect(await receiveFileBytes(bob.client, bob.received[0]!.file!)).toEqual(bytes);
    expect(stored()).toEqual([sent.id]); // Carol is still waiting
    expect(await receiveFileBytes(carol.client, carol.received[0]!.file!)).toEqual(bytes);
    expect(stored()).toEqual([]);
  });

  it('is refused, and not acknowledged, when it was altered on the server — and can be fetched again', async () => {
    const { alice, bob } = await world();
    const bytes = photo(3000);
    const { attachment: sent } = await sendFileBytes(alice.client, [bob.identity.deviceId], { bytes });
    await until(() => bob.received.length === 1);
    const path = join(root, sent.id);
    const good = readFileSync(path);
    const altered = Buffer.from(good);
    altered[altered.length - 1]! ^= 1;
    writeFileSync(path, altered);
    await expect(receiveFileBytes(bob.client, bob.received[0]!.file!)).rejects.toBeInstanceOf(FileRejected);
    expect(stored()).toEqual([sent.id]);
    // Put right again: the grant is still there, so a second try works.
    writeFileSync(path, good);
    expect(await receiveFileBytes(bob.client, bob.received[0]!.file!)).toEqual(bytes);
  });

  it('says so when the download fails, and stops when the links for it run out (D27)', async () => {
    const { alice, bob } = await world();
    await sendFileBytes(alice.client, [bob.identity.deviceId], { bytes: photo(100) });
    await until(() => bob.received.length === 1);
    const file = bob.received[0]!.file!;
    const failing: Fetch = async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) });
    for (let n = 0; n < FILE_DOWNLOAD_LINKS_MAX; n++) {
      await expect(receiveFileBytes(bob.client, file, failing)).rejects.toEqual(
        new FileTransferError('the download was refused: 503'),
      );
    }
    await expect(receiveFileBytes(bob.client, file)).rejects.toEqual(new ServerError('file_invalid'));
  });

  it('is not sent to someone who is not a contact: nothing is uploaded', async () => {
    const { alice } = await world();
    const stranger = generateIdentity();
    await expect(sendFileBytes(alice.client, [stranger.deviceId], { bytes: photo(10) })).rejects.toBeInstanceOf(NotAContact);
    expect(stored()).toEqual([]);
  });

  it('is refused when too large for memory, before anything is asked of the server', async () => {
    const { alice, bob } = await world();
    const never: Fetch = async () => {
      throw new Error('no request should be made');
    };
    const big = { length: FILE_IN_MEMORY_MAX_BYTES + 1 } as Uint8Array;
    await expect(sendFileBytes(alice.client, [bob.identity.deviceId], { bytes: big }, '', never)).rejects.toBeInstanceOf(
      FileTransferError,
    );
    // A message claiming a huge file: refused without using up one of the few links.
    const { attachment: sent } = await sendFileBytes(alice.client, [bob.identity.deviceId], { bytes: photo(10) });
    const claimed = { ...sent, size: FILE_IN_MEMORY_MAX_BYTES + 1 };
    await expect(receiveFileBytes(bob.client, claimed, never)).rejects.toBeInstanceOf(FileTransferError);
    for (let n = 0; n < FILE_DOWNLOAD_LINKS_MAX; n++) await bob.client.downloadLink(sent.id);
  });

  it('says so when the upload is refused, and sends no message', async () => {
    const { alice, bob } = await world();
    const refusing: Fetch = async () => ({ ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(sendFileBytes(alice.client, [bob.identity.deviceId], { bytes: photo(10) }, '', refusing)).rejects.toEqual(
      new FileTransferError('the upload was refused: 403'),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(bob.received).toEqual([]);
  });
});

describe('the name a received file is kept under', () => {
  const id = 'F'.repeat(43);

  it('is the sender’s name for it, as a plain file name — never a path', () => {
    expect(safeFileName('cat.png', id)).toBe('cat.png');
    expect(safeFileName('../../etc/passwd', id)).toBe('_.._etc_passwd');
    expect(safeFileName('..\\..\\boot.ini', id)).toBe('_.._boot.ini');
    expect(safeFileName('C:\\Users\\x.txt', id)).toBe('C__Users_x.txt');
    expect(safeFileName('.bashrc', id)).toBe('bashrc');
    expect(safeFileName('a\u0000b\nc', id)).toBe('abc');
  });

  it('is made up when there is none to use', () => {
    expect(safeFileName(undefined, id)).toBe('file-FFFFFFFF');
    expect(safeFileName('  ...  ', id)).toBe('file-FFFFFFFF');
  });

  it('is kept short, with its extension', () => {
    const name = safeFileName(`${'a'.repeat(300)}.jpeg`, id);
    expect(name).toHaveLength(120);
    expect(name.endsWith('.jpeg')).toBe(true);
  });
});
