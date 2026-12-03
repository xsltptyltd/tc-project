// Files between two clients, through the local server and its file links: the whole path
// of D22 on one machine — ask over the websocket, upload and download over HTTP.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptFile, encryptFile, generateIdentity, init, newFileKey, type Identity } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { MemoryContactBook, NotAContact, ServerError, TcClient, type IncomingMessage } from '../src';

let server: LocalServer;
let root: string;
const clients: TcClient[] = [];
const books = new Map<string, MemoryContactBook>();
const bookOf = (identity: Identity) =>
  books.get(identity.deviceId) ?? books.set(identity.deviceId, new MemoryContactBook()).get(identity.deviceId)!;

async function start(options: { messageTtlSeconds?: number; withFiles?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'tc-files-'));
  server = await startLocalServer(0, '127.0.0.1', {
    messageTtlSeconds: options.messageTtlSeconds,
    ...(options.withFiles !== false && { filesRoot: root }),
  });
}

async function connect(identity = generateIdentity()) {
  const client = new TcClient(identity, server.url, bookOf(identity));
  clients.push(client);
  await client.connect();
  return { client, identity };
}

/** In each other's books (D20) and contacts on the server (D19), as after meeting. */
async function contacts(a: Identity, b: Identity, { onServer = true, inBooks = true } = {}) {
  if (onServer) server.store.addContact(a.deviceId, b.deviceId);
  if (inBooks) {
    await bookOf(a).put({ deviceId: b.deviceId, initials: 'BB', label: 'BB' });
    await bookOf(b).put({ deviceId: a.deviceId, initials: 'AZ', label: 'AZ' });
  }
}

/** Bytes standing in for an encrypted file. */
const ciphertext = (length: number) => new Uint8Array(Array.from({ length }, (_, i) => (i * 31 + 5) % 256));

beforeAll(() => init());
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
  books.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('a file between two contacts', () => {
  it('goes up by the sender’s link and comes down by the receiver’s, byte for byte', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const bytes = ciphertext(2048);

    const upload = await alice.client.uploadLink(bob.identity.deviceId, 2048);
    expect(upload).toMatchObject({ to: [bob.identity.deviceId], size: 2048, expiresIn: 120 });
    expect((await fetch(upload.url, { method: 'PUT', body: bytes })).status).toBe(200);

    const download = await bob.client.downloadLink(upload.fileId);
    expect(download).toMatchObject({ fileId: upload.fileId, from: alice.identity.deviceId, name: 'AZ', size: 2048 });
    const res = await fetch(download.url);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);

    // All the server has is the bytes, under an id: no names, no sender, no receiver.
    expect(readdirSync(root).filter((name) => !name.startsWith('.'))).toEqual([upload.fileId]);
    expect(new Uint8Array(readFileSync(join(root, upload.fileId)))).toEqual(bytes);
  });

  it('takes no more than the size asked for', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const upload = await alice.client.uploadLink(bob.identity.deviceId, 100);
    expect((await fetch(upload.url, { method: 'PUT', body: ciphertext(101) })).status).toBe(413);
    const download = await bob.client.downloadLink(upload.fileId);
    expect((await fetch(download.url)).status).toBe(404);
  });

  it('can be asked for by its receiver before it is uploaded: 404 until then', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const upload = await alice.client.uploadLink(bob.identity.deviceId, 10);
    const download = await bob.client.downloadLink(upload.fileId);
    expect((await fetch(download.url)).status).toBe(404);
    await fetch(upload.url, { method: 'PUT', body: ciphertext(10) });
    expect((await fetch(download.url)).status).toBe(200);
  });

  it('cannot be downloaded by anyone else: not the sender, not another contact', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    await contacts(alice.identity, bob.identity);
    await contacts(alice.identity, carol.identity);
    const { fileId } = await alice.client.uploadLink(bob.identity.deviceId, 10);
    for (const other of [alice.client, carol.client]) {
      await expect(other.downloadLink(fileId)).rejects.toEqual(new ServerError('file_invalid'));
    }
  });

  it('cannot be downloaded once the receiver has removed the sender', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const upload = await alice.client.uploadLink(bob.identity.deviceId, 10);
    await fetch(upload.url, { method: 'PUT', body: ciphertext(10) });
    await bob.client.removeContact(alice.identity.deviceId);
    await expect(bob.client.downloadLink(upload.fileId)).rejects.toEqual(new ServerError('file_invalid'));
  });

  it('is gone after its lifetime — a message’s: no download link, and its links refused', async () => {
    // In real time, on the server's clock, which counts whole seconds: a lifetime of N
    // seconds ends between N−1 and N seconds from now. Two, so that what must happen
    // before it ends always has a full second; the rules themselves are tested on a held
    // clock (ws-backend: file-transfers.test.ts, local-file-storage.test.ts).
    await start({ messageTtlSeconds: 2 });
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const upload = await alice.client.uploadLink(bob.identity.deviceId, 10);
    expect(upload.expiresIn).toBe(2);
    expect((await fetch(upload.url, { method: 'PUT', body: ciphertext(10) })).status).toBe(200);
    const download = await bob.client.downloadLink(upload.fileId);
    await expect
      .poll(async () => (await fetch(download.url)).status, { timeout: 5000, interval: 100 })
      .toBe(403);
    await expect(bob.client.downloadLink(upload.fileId)).rejects.toEqual(new ServerError('file_invalid'));
  });
});

describe('an encrypted file, the whole way (D23)', () => {
  it('goes encrypted with its own key, its key in a message, and comes back decrypted', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const photo = ciphertext(200_000); // bytes of every value: call it a photo

    // 1. A new key, and the file encrypted with it.
    const key = newFileKey();
    const parts: Uint8Array[] = [];
    const { check, encryptedSize } = await encryptFile([photo], key, (bytes) => void parts.push(bytes));
    const encrypted = new Uint8Array(Buffer.concat(parts));
    // 2–3. A link for the encrypted size, and the upload.
    const upload = await alice.client.uploadLink(bob.identity.deviceId, encryptedSize);
    expect((await fetch(upload.url, { method: 'PUT', body: encrypted })).status).toBe(200);
    // 4. The id, key and check in an ordinary encrypted message.
    const arrived = new Promise<IncomingMessage>((resolve) => bob.client.onMessage(resolve));
    const note = JSON.stringify({ fileId: upload.fileId, key, check });
    const { messageId } = await alice.client.send(bob.identity.deviceId, note);
    // What the server holds: the message, which does not show the key…
    expect(JSON.stringify(server.store.messages.get(messageId))).not.toContain(key);
    // …and the file, which does not show the photo.
    const stored = readFileSync(join(root, upload.fileId));
    expect(stored.subarray(0, 4).toString()).toBe('TCF1');
    expect(stored.includes(Buffer.from(photo.subarray(0, 64)))).toBe(false);
    // 5. Bob reads the message.
    const received = JSON.parse((await arrived).text) as { fileId: string; key: string; check: string };
    // 6. A download link, the download, and the file decrypted — if nothing was changed.
    const download = await bob.client.downloadLink(received.fileId);
    const got = new Uint8Array(await (await fetch(download.url)).arrayBuffer());
    const out: Uint8Array[] = [];
    await decryptFile([got], received, (bytes) => void out.push(bytes));
    expect(Buffer.concat(out).equals(Buffer.from(photo))).toBe(true);
  });
});

/** Encrypts `plain` with a new key; resolves the encrypted bytes and the attachment to send. */
async function encrypted(plain: Uint8Array, name = 'photo.png') {
  const key = newFileKey();
  const parts: Uint8Array[] = [];
  const { check } = await encryptFile([plain], key, (bytes) => void parts.push(bytes));
  const bytes = new Uint8Array(Buffer.concat(parts));
  return { bytes, attachment: (id: string) => ({ id, key, check, size: plain.length, name }) };
}

/** What a receiver does with a message carrying a file: link, download, verify, decrypt. */
async function receive(client: TcClient, message: IncomingMessage): Promise<Buffer> {
  const { file } = message;
  if (!file) throw new Error('no file in that message');
  const link = await client.downloadLink(file.id);
  const res = await fetch(link.url);
  if (!res.ok) throw new Error(`download: ${res.status}`);
  const out: Uint8Array[] = [];
  await decryptFile([new Uint8Array(await res.arrayBuffer())], file, (bytes) => void out.push(bytes));
  return Buffer.concat(out);
}

const nextMessage = (client: TcClient) => new Promise<IncomingMessage>((resolve) => client.onMessage(resolve));

describe('a file in a message (D24)', () => {
  it('arrives with the message, as part of it: id, key, check, size, name — readable only by the receiver', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    const photo = ciphertext(5000);
    const { bytes, attachment } = await encrypted(photo);
    const upload = await alice.client.uploadLink(bob.identity.deviceId, bytes.length);
    await fetch(upload.url, { method: 'PUT', body: bytes });

    const arriving = nextMessage(bob.client);
    const { messageId } = await alice.client.send(bob.identity.deviceId, 'the photo', attachment(upload.fileId));
    const stored = JSON.stringify(server.store.messages.get(messageId));
    expect(stored).not.toContain(attachment(upload.fileId).key); // the key, inside the encryption
    expect(stored).not.toContain('photo.png');

    const message = await arriving;
    expect(message).toMatchObject({ text: 'the photo', file: attachment(upload.fileId) });
    expect((await receive(bob.client, message)).equals(Buffer.from(photo))).toBe(true);
  });

  it('waits for a receiver who is offline — the message as before, the file with it', async () => {
    await start();
    const alice = await connect();
    const bobIdentity = generateIdentity();
    await contacts(alice.identity, bobIdentity);
    const photo = ciphertext(3000);
    const { bytes, attachment } = await encrypted(photo);
    const upload = await alice.client.uploadLink(bobIdentity.deviceId, bytes.length);
    await fetch(upload.url, { method: 'PUT', body: bytes });
    const { messageId } = await alice.client.send(bobIdentity.deviceId, '', attachment(upload.fileId));
    expect(server.store.messages.has(messageId)).toBe(true); // kept for Bob

    // Bob connects later: the message comes on his fetch, the file is still there.
    const bob = new TcClient(bobIdentity, server.url, bookOf(bobIdentity));
    clients.push(bob);
    const arriving = nextMessage(bob);
    await bob.connect();
    const message = await arriving;
    expect((await receive(bob, message)).equals(Buffer.from(photo))).toBe(true);
    // The message is gone from the backend once received, as always (D9)…
    await vi.waitFor(() => expect(server.store.messages.has(messageId)).toBe(false));
    // …and the file once Bob says he has it.
    await bob.acknowledgeFile(upload.fileId);
    await expect(bob.downloadLink(upload.fileId)).rejects.toEqual(new ServerError('file_invalid'));
    expect(readdirSync(root)).not.toContain(upload.fileId);
  });

  it('shared: uploaded once; gone for each who has it; kept for who waits; deleted after the last', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    const carol = await connect();
    await contacts(alice.identity, bob.identity);
    await contacts(alice.identity, carol.identity);
    const photo = ciphertext(4000);
    const { bytes, attachment } = await encrypted(photo);
    // One encryption, one upload, for both.
    const upload = await alice.client.uploadLink([bob.identity.deviceId, carol.identity.deviceId], bytes.length);
    await fetch(upload.url, { method: 'PUT', body: bytes });
    const [toBob, toCarol] = [nextMessage(bob.client), nextMessage(carol.client)];
    // The key to each, in a message of its own: cheap, the file is not encrypted again.
    await alice.client.send(bob.identity.deviceId, '', attachment(upload.fileId));
    await alice.client.send(carol.identity.deviceId, '', attachment(upload.fileId));

    // Bob has it, and says so: he can no longer download it.
    expect((await receive(bob.client, await toBob)).equals(Buffer.from(photo))).toBe(true);
    await bob.client.acknowledgeFile(upload.fileId);
    await expect(bob.client.downloadLink(upload.fileId)).rejects.toEqual(new ServerError('file_invalid'));
    // The bytes are still where they were, for Carol, who has not had it yet.
    expect(readdirSync(root)).toContain(upload.fileId);
    const carolsLink = await carol.client.downloadLink(upload.fileId);
    expect((await receive(carol.client, await toCarol)).equals(Buffer.from(photo))).toBe(true);

    // Carol is the last: the file is deleted at once — even her link, still valid, finds nothing.
    await carol.client.acknowledgeFile(upload.fileId);
    expect(readdirSync(root)).not.toContain(upload.fileId);
    expect((await fetch(carolsLink.url)).status).toBe(404);
  });
});

describe('who the device trusts (D20)', () => {
  it('asks for no link to someone not in its book: refused before anything is sent', async () => {
    await start();
    const alice = await connect();
    const stranger = generateIdentity();
    // Contacts as far as the server knows, but never met on this device.
    await contacts(alice.identity, stranger, { inBooks: false });
    await expect(alice.client.uploadLink(stranger.deviceId, 10)).rejects.toBeInstanceOf(NotAContact);
    expect(server.store.files.size).toBe(0);
  });

  it('asks for no shared link if any of its receivers is not in its book — not only the first', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    const stranger = generateIdentity();
    await contacts(alice.identity, bob.identity);
    await contacts(alice.identity, stranger, { inBooks: false }); // on the server only
    for (const to of [[bob.identity.deviceId, stranger.deviceId], [stranger.deviceId, bob.identity.deviceId]]) {
      await expect(alice.client.uploadLink(to, 10)).rejects.toBeInstanceOf(NotAContact);
    }
    expect(server.store.files.size).toBe(0);
  });

  it('is refused by the backend too, for someone in its book the backend does not have (D19)', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity, { onServer: false });
    await expect(alice.client.uploadLink(bob.identity.deviceId, 10)).rejects.toEqual(new ServerError('not_a_contact'));
  });

  it('takes no file from a key it never met, whatever the backend says', async () => {
    await start();
    const alice = await connect();
    const bob = await connect();
    // Contacts on the server only: Bob's device never met Alice.
    server.store.addContact(alice.identity.deviceId, bob.identity.deviceId);
    await bookOf(alice.identity).put({ deviceId: bob.identity.deviceId, initials: 'BB', label: 'BB' });
    const { fileId } = await alice.client.uploadLink(bob.identity.deviceId, 10);
    await expect(bob.client.downloadLink(fileId)).rejects.toBeInstanceOf(NotAContact);
  });
});

describe('a server with nowhere to keep files', () => {
  it('answers files_unavailable to both links', async () => {
    await start({ withFiles: false });
    const alice = await connect();
    const bob = await connect();
    await contacts(alice.identity, bob.identity);
    await expect(alice.client.uploadLink(bob.identity.deviceId, 10)).rejects.toEqual(
      new ServerError('files_unavailable'),
    );
    await expect(bob.client.downloadLink('F'.repeat(43))).rejects.toEqual(new ServerError('files_unavailable'));
  });
});
