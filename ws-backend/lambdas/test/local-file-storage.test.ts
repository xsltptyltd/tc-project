// What is particular to the local FileStorage: the directory, the key beside the files,
// and how its HTTP side deals with bodies. What any FileStorage does is in
// file-storage-contract.test.ts.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalFileStorage, SIGNING_KEY_FILE } from '../src/adapters/local-file-storage';
import { newFileId } from '../src/core/files';
import { filesBaseUrl, parseFileLinksArgs, runFileLinks } from '../local/file-links';
import { startLocalServer, type LocalServer } from '../local/server';

const roots: string[] = [];
let server: LocalServer | undefined;

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'tc-files-'));
  roots.push(root);
  return root;
}

/** The local server with files in a fresh directory. */
async function serverWithFiles(root = newRoot()) {
  server = await startLocalServer(0, '127.0.0.1', { filesRoot: root });
  return { server, files: server.files!, root };
}

/** Servers a test started on its own, closed after it. */
const closing: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  await server?.close();
  server = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The names in the directory, other than the key. */
const contents = (root: string) => readdirSync(root).filter((name) => name !== SIGNING_KEY_FILE);

/**
 * A PUT sent by hand, to control what fetch does not: the headers, sending the body in
 * pieces, stopping half way. Resolves the status, or 'closed' if the server hung up.
 */
function rawPut(
  url: string,
  headers: Record<string, string>,
  send: (req: ReturnType<typeof request>) => void,
): Promise<{ status: number | 'closed'; continued: boolean }> {
  return new Promise((resolve) => {
    let continued = false;
    const req = request(url, { method: 'PUT', headers });
    req.on('continue', () => {
      continued = true;
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode!, continued });
      req.destroy();
    });
    req.on('error', () => resolve({ status: 'closed', continued }));
    send(req);
  });
}

describe('the local file storage', () => {
  it('keeps a file as a file named by its id, holding exactly the bytes uploaded', async () => {
    const { files, root } = await serverWithFiles();
    const fileId = newFileId();
    const bytes = new Uint8Array([0, 255, 1, 254, 10, 13]);
    const upload = await files.createUploadLink(fileId, { size: 6, expiresInSeconds: 60 });
    await fetch(upload.url, { method: 'PUT', body: bytes });
    expect(contents(root)).toEqual([fileId]);
    expect(new Uint8Array(readFileSync(join(root, fileId)))).toEqual(bytes);
    await files.deleteFile(fileId);
    expect(contents(root)).toEqual([]);
  });

  it('makes its signing key on first use, 32 random bytes only its owner can read', () => {
    const root = newRoot();
    new LocalFileStorage({ root, baseUrl: 'http://127.0.0.1:1' });
    const key = join(root, SIGNING_KEY_FILE);
    expect(readFileSync(key)).toHaveLength(32);
    expect(statSync(key).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual([SIGNING_KEY_FILE]);
  });

  it('creates its directory if it is missing', () => {
    const root = join(newRoot(), 'deeper', '.tc-files');
    new LocalFileStorage({ root, baseUrl: 'http://127.0.0.1:1' });
    expect(readdirSync(root)).toEqual([SIGNING_KEY_FILE]);
  });

  it('shares its key with any other instance on the same directory — as file-links does with the server', async () => {
    const { server, root } = await serverWithFiles();
    const elsewhere = new LocalFileStorage({ root, baseUrl: `http://127.0.0.1:${server.port}` });
    const fileId = newFileId();
    const upload = await elsewhere.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    expect((await fetch(upload.url, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status).toBe(200);
  });

  it('refuses links signed with another directory’s key', async () => {
    const { server } = await serverWithFiles();
    const stranger = new LocalFileStorage({ root: newRoot(), baseUrl: `http://127.0.0.1:${server.port}` });
    const upload = await stranger.createUploadLink(newFileId(), { size: 3, expiresInSeconds: 60 });
    expect((await fetch(upload.url, { method: 'PUT', body: new Uint8Array([1]) })).status).toBe(403);
  });

  it('refuses to start on a key file that is not a key', () => {
    const root = newRoot();
    writeFileSync(join(root, SIGNING_KEY_FILE), 'oops');
    expect(() => new LocalFileStorage({ root, baseUrl: 'http://127.0.0.1:1' })).toThrow('is not a signing key');
  });

  it('refuses an upload declared larger or smaller on its headers alone, before the body is sent', async () => {
    const { files, root } = await serverWithFiles();
    const upload = await files.createUploadLink(newFileId(), { size: 100, expiresInSeconds: 60 });
    // What curl does with a large file: it waits for "100 Continue" before sending it.
    for (const [length, status] of [['5000', 413], ['99', 400]] as const) {
      const result = await rawPut(upload.url, { 'Content-Length': length, Expect: '100-continue' }, () => {});
      expect(result, `${length} bytes`).toEqual({ status, continued: false });
    }
    expect(contents(root)).toEqual([]);
  });

  it('asks for the body of an upload of the right size, when asked to', async () => {
    const { files } = await serverWithFiles();
    const upload = await files.createUploadLink(newFileId(), { size: 3, expiresInSeconds: 60 });
    const result = await rawPut(upload.url, { 'Content-Length': '3', Expect: '100-continue' }, (req) => {
      req.on('continue', () => req.end(Buffer.from([1, 2, 3])));
    });
    expect(result).toEqual({ status: 200, continued: true });
  });

  it('refuses an upload that does not declare its length — 411, as S3 does — leaving nothing behind', async () => {
    const { files, root } = await serverWithFiles();
    const fileId = newFileId();
    const upload = await files.createUploadLink(fileId, { size: 100, expiresInSeconds: 60 });
    const result = await rawPut(upload.url, { 'Transfer-Encoding': 'chunked' }, (req) => {
      req.write(Buffer.alloc(50, 1));
      req.end(Buffer.alloc(50, 2)); // the right size, but never said
    });
    expect(result.status).toBe(411);
    await vi.waitFor(() => expect(contents(root)).toEqual([]));
  });

  it('keeps nothing of an upload cut off half way, and not the file it would have replaced either', async () => {
    const { files, root } = await serverWithFiles();
    const fileId = newFileId();
    const first = await files.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    await fetch(first.url, { method: 'PUT', body: new Uint8Array([7, 7, 7]) });
    const second = await files.createUploadLink(fileId, { size: 100, expiresInSeconds: 60 });
    const req = request(second.url, { method: 'PUT', headers: { 'Content-Length': '100' } });
    req.on('error', () => {});
    req.write(Buffer.alloc(40));
    // Wait until the server is writing it aside, then hang up.
    await vi.waitFor(() => expect(contents(root).some((name) => name.startsWith('.upload-'))).toBe(true));
    req.destroy();
    await vi.waitFor(() => expect(contents(root)).toEqual([fileId]));
    expect(readFileSync(join(root, fileId))).toEqual(Buffer.from([7, 7, 7]));
  });

  it('answers only GET and PUT: a link cannot delete', async () => {
    const { files, root } = await serverWithFiles();
    const fileId = newFileId();
    const upload = await files.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    await fetch(upload.url, { method: 'PUT', body: new Uint8Array([1, 2, 3]) });
    const link = await files.createDownloadLink(fileId, { expiresInSeconds: 60 });
    const res = await fetch(link.url, { method: 'DELETE' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, PUT');
    expect(contents(root)).toEqual([fileId]);
  });

  it('lets a page in a browser use its links: any origin, and a preflight answered without touching anything', async () => {
    const { files, root } = await serverWithFiles();
    const fileId = newFileId();
    const upload = await files.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    const preflight = await fetch(upload.url, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:8081', 'Access-Control-Request-Method': 'PUT' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, PUT');
    expect(contents(root)).toEqual([]);
    const put = await fetch(upload.url, { method: 'PUT', body: new Uint8Array([1, 2, 3]) });
    expect(put.headers.get('access-control-allow-origin')).toBe('*');
    // A refusal can be read by the page too, not only a success.
    const refused = await fetch(`${upload.url}x`);
    expect(refused.status).toBe(403);
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('finds nothing outside its directory, and not its key', async () => {
    const { server } = await serverWithFiles();
    const base = `http://127.0.0.1:${server.port}/files/`;
    for (const path of ['..%2F..%2Fetc%2Fpasswd', SIGNING_KEY_FILE, '', `${newFileId()}/x`]) {
      expect((await fetch(`${base}${path}`)).status).toBe(404);
    }
  });

  it('sends a file as bytes, with their length', async () => {
    const { files } = await serverWithFiles();
    const fileId = newFileId();
    const upload = await files.createUploadLink(fileId, { size: 5, expiresInSeconds: 60 });
    await fetch(upload.url, { method: 'PUT', body: new Uint8Array(5) });
    const res = await fetch((await files.createDownloadLink(fileId, { expiresInSeconds: 60 })).url);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-length')).toBe('5');
  });
});

describe('expiry to the second, on a clock the test holds', () => {
  // The contract tests expiry with a margin, against real time, as S3 requires; here the
  // clock stands still, so the last second can be tried.
  const T = 1_800_000_000;
  /** A storage on a held clock, answering its own links — so links are checked on that clock too. */
  async function held() {
    const clock = { now: T };
    let files: LocalFileStorage | undefined;
    const http = createServer((req, res) => void files!.handle(req, res));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    closing.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
    const { port } = http.address() as AddressInfo;
    files = new LocalFileStorage({ root: newRoot(), baseUrl: `http://127.0.0.1:${port}`, now: () => clock.now });
    return { files, clock };
  }

  it('leaves an upload link usable until its last second, and refuses it from then on', async () => {
    const { files, clock } = await held();
    const [early, late] = [newFileId(), newFileId()];
    const first = await files.createUploadLink(early, { size: 10, expiresInSeconds: 60 });
    const second = await files.createUploadLink(late, { size: 10, expiresInSeconds: 60 });
    clock.now = T + 59;
    expect((await fetch(first.url, { method: 'PUT', body: new Uint8Array(10) })).status).toBe(200);
    clock.now = T + 60;
    expect((await fetch(second.url, { method: 'PUT', body: new Uint8Array(10) })).status).toBe(403);
  });

  it('leaves a download link usable until its last second, and refuses it from then on', async () => {
    const { files, clock } = await held();
    const fileId = newFileId();
    const upload = await files.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    await fetch(upload.url, { method: 'PUT', body: new Uint8Array(3) });
    const link = await files.createDownloadLink(fileId, { expiresInSeconds: 60 });
    clock.now = T + 59;
    expect((await fetch(link.url)).status).toBe(200);
    clock.now = T + 60;
    expect((await fetch(link.url)).status).toBe(403);
  });
});

describe('sweeping the local file storage', () => {
  const T = 1_800_000_000;

  /** A storage on a fresh directory whose clock the test moves, with files uploaded at given times. */
  function storageWith(uploadedAt: Record<string, number>) {
    const root = newRoot();
    const clock = { now: T };
    const files = new LocalFileStorage({ root, baseUrl: 'http://127.0.0.1:1', now: () => clock.now });
    for (const [fileId, at] of Object.entries(uploadedAt)) {
      writeFileSync(join(root, fileId), 'ciphertext');
      utimesSync(join(root, fileId), at, at);
    }
    return { files, root, clock };
  }

  it('deletes the files uploaded a lifetime ago or more, and keeps the others', async () => {
    const [old, edge, fresh] = [newFileId(), newFileId(), newFileId()];
    const { files, root } = storageWith({ [old]: T - 500, [edge]: T - 120, [fresh]: T - 119 });
    await files.sweep(120);
    expect(contents(root)).toEqual([fresh]);
  });

  it('never deletes a file before it expires: one is uploaded after its link, which starts its lifetime', async () => {
    // Link made at T, so the file expires at T + 120; uploaded at T + 100.
    const fileId = newFileId();
    const { files, root, clock } = storageWith({ [fileId]: T + 100 });
    for (const now of [T + 119, T + 120, T + 219]) {
      clock.now = now;
      await files.sweep(120);
      expect(contents(root), `at T + ${now - T}`).toEqual([fileId]);
    }
    // At most one lifetime late.
    clock.now = T + 220;
    await files.sweep(120);
    expect(contents(root)).toEqual([]);
  });

  it('leaves the signing key, and uploads still being written, alone', async () => {
    const { files, root } = storageWith({});
    writeFileSync(join(root, '.upload-abc'), 'half');
    utimesSync(join(root, '.upload-abc'), T - 1000, T - 1000);
    utimesSync(join(root, SIGNING_KEY_FILE), T - 1000, T - 1000);
    await files.sweep(120);
    expect(readdirSync(root).sort()).toEqual(['.signing-key', '.upload-abc']);
  });

  it('is run by the local server, every sweep interval, by a file’s lifetime — a message’s', async () => {
    const root = newRoot();
    server = await startLocalServer(0, '127.0.0.1', { filesRoot: root, messageTtlSeconds: 1, sweepIntervalMs: 50 });
    const fileId = newFileId();
    // The link lasts long enough to be used whatever the second it starts in: the file's
    // age is what counts here, not the link's.
    const upload = await server.files!.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
    expect((await fetch(upload.url, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status).toBe(200);
    // Not before a second has passed, whole seconds being what the server counts…
    expect(contents(root)).toEqual([fileId]);
    // …and gone within two: uploaded during second S, deleted once the clock reads S + 2.
    await vi.waitFor(() => expect(contents(root)).toEqual([]), { timeout: 3000, interval: 50 });
  });
});

describe('the local server', () => {
  it('answers file links on its own port, over http, when given a directory', async () => {
    const { server, files } = await serverWithFiles();
    const link = await files.createDownloadLink(newFileId(), { expiresInSeconds: 60 });
    expect(link.url.startsWith(`http://127.0.0.1:${server.port}/files/`)).toBe(true);
    expect((await fetch(link.url)).status).toBe(404);
  });

  it('points its links where it is told the devices reach it, when that is not this machine', async () => {
    server = await startLocalServer(0, '127.0.0.1', { filesRoot: newRoot(), filesUrl: 'http://192.168.1.20:8787' });
    const link = await server.files!.createDownloadLink(newFileId(), { expiresInSeconds: 60 });
    expect(link.url.startsWith('http://192.168.1.20:8787/files/')).toBe(true);
  });

  it('has no files without a directory, and answers http as before', async () => {
    server = await startLocalServer();
    expect(server.files).toBeUndefined();
    expect((await fetch(`http://127.0.0.1:${server.port}/files/${newFileId()}`)).status).toBe(426);
  });

  it('still answers anything else with 426, files or not', async () => {
    const { server } = await serverWithFiles();
    expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(426);
  });
});

describe('npm run file-links', () => {
  it('makes a new id with links that work with the running server', async () => {
    const { server, root } = await serverWithFiles();
    const files = new LocalFileStorage({ root, baseUrl: filesBaseUrl(server.url) });
    const fileId = newFileId();
    const lines = await runFileLinks(files, { command: 'links', size: 2048, expiresInSeconds: 900 }, () => fileId);
    const [upload, download] = lines.filter((line) => line.startsWith('  http')).map((line) => line.trim());
    expect(lines[0]).toBe(`file id   ${fileId}`);
    expect((await fetch(upload, { method: 'PUT', body: new Uint8Array(2048) })).status).toBe(200);
    expect((await fetch(download)).status).toBe(200);
    // The curl lines quote the links: they have & in them.
    expect(lines).toContain(`  curl -fT ./test.png '${upload}'`);

    await runFileLinks(files, { command: 'delete', fileId });
    expect((await fetch(download)).status).toBe(404);
  });

  it('points links at the websocket server’s host and port, over http', () => {
    expect(filesBaseUrl('ws://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(filesBaseUrl('wss://example.com/dev')).toBe('https://example.com');
    expect(() => filesBaseUrl('ftp://example.com')).toThrow('TC_URL');
  });

  it('reads its arguments, with defaults, and refuses what it cannot use', () => {
    expect(parseFileLinksArgs(['--size', '2048'])).toEqual({
      command: 'links',
      size: 2048,
      expiresInSeconds: 120, // FILE_LINK_TTL_SECONDS: a link lasts two minutes
    });
    expect(parseFileLinksArgs(['--size', '5', '--expires-in', '60'])).toMatchObject({ size: 5, expiresInSeconds: 60 });
    const fileId = newFileId();
    expect(parseFileLinksArgs(['--delete', fileId])).toEqual({ command: 'delete', fileId });
    expect(parseFileLinksArgs(['--help'])).toEqual({ command: 'help' });
    for (const bad of [
      ['--size', '0'],
      ['--size', '1e3'],
      ['--size', '-5'],
      ['--expires-in', '60'], // no size
      ['--expires-in', '86401'],
      ['--delete', 'nope'],
      ['--delete', fileId, '--size', '5'],
      ['--nope'],
      ['stray'],
    ]) {
      expect(() => parseFileLinksArgs(bad), bad.join(' ')).toThrow();
    }
  });
});
