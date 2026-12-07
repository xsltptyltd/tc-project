// The FileStorage for development: files in a directory (TC_FILES), behind links signed
// with a key kept in that directory. It also answers those links — checks the signature
// and the expiry, stores or serves the bytes — which is what S3 does on AWS. The local
// server hands it every HTTP request under /files/ (local/server.ts).
//
// A link, modelled on an S3 presigned URL but simpler:
//
//   http://127.0.0.1:8787/files/<id>?expires=<epoch s>&size=<n>&signature=<hmac>
//
// The signature is HMAC-SHA256 over the method, the path, the expiry and, to upload, the
// size — so a download link cannot upload, and no part can be changed. An upload must be
// exactly that size, as on S3, where the length is signed into the link (D25).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { checkFileId, checkLinkTtl, checkSize, isFileId } from '../core/files';
import type { FileLink, FileStorage } from '../core/ports';

/** Every link's path starts with this; the local server sends these requests here. */
export const FILES_PATH = '/files/';
/** The signing key, beside the files: whoever shares the directory can make links. */
export const SIGNING_KEY_FILE = '.signing-key';
const KEY_BYTES = 32;

export interface LocalFileStorageOptions {
  /** The directory the files are kept in; created if missing. */
  root: string;
  /** Where the links point: the server that answers them, e.g. `http://127.0.0.1:8787`. */
  baseUrl: string;
  /** epoch seconds; what a link's expiry is counted from, and checked against */
  now?: () => number;
}

type Method = 'GET' | 'PUT';

export class LocalFileStorage implements FileStorage {
  readonly root: string;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly key: Buffer;

  constructor({ root, baseUrl, now = () => Math.floor(Date.now() / 1000) }: LocalFileStorageOptions) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.root = root;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.now = now;
    this.key = signingKey(join(root, SIGNING_KEY_FILE));
  }

  async createUploadLink(
    fileId: string,
    { size, expiresInSeconds }: { size: number; expiresInSeconds: number },
  ): Promise<FileLink> {
    checkFileId(fileId);
    checkSize(size);
    checkLinkTtl(expiresInSeconds);
    const expiresAt = this.now() + expiresInSeconds;
    const signature = this.sign('PUT', fileId, expiresAt, size);
    return {
      url: `${this.baseUrl}${FILES_PATH}${fileId}?expires=${expiresAt}&size=${size}&signature=${signature}`,
      expiresAt,
    };
  }

  async createDownloadLink(fileId: string, { expiresInSeconds }: { expiresInSeconds: number }): Promise<FileLink> {
    checkFileId(fileId);
    checkLinkTtl(expiresInSeconds);
    const expiresAt = this.now() + expiresInSeconds;
    const signature = this.sign('GET', fileId, expiresAt);
    return { url: `${this.baseUrl}${FILES_PATH}${fileId}?expires=${expiresAt}&signature=${signature}`, expiresAt };
  }

  async deleteFile(fileId: string): Promise<void> {
    checkFileId(fileId);
    await rm(this.path(fileId), { force: true });
  }

  /**
   * Deletes every file uploaded `maxAgeSeconds` ago or more — what an S3 lifecycle rule
   * does, by age. Given the files' lifetime, that is only files that have expired: one is
   * uploaded after its link is made, so it is never deleted early, and at most one
   * lifetime late. Reads do not wait for it: links end when their file does (D8).
   */
  async sweep(maxAgeSeconds: number): Promise<void> {
    const before = (this.now() - maxAgeSeconds) * 1000;
    for (const name of await readdir(this.root)) {
      if (!isFileId(name)) continue; // the key, and uploads still being written
      try {
        if ((await stat(join(this.root, name))).mtimeMs <= before) await rm(join(this.root, name), { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; // deleted meanwhile
      }
    }
  }

  /** Whether a request is for a file link: the only requests `handle` answers. */
  static handles(requestUrl: string | undefined): boolean {
    return (requestUrl ?? '').startsWith(FILES_PATH);
  }

  /**
   * Answers one HTTP request for a link: PUT stores the body, GET sends the file.
   * 403 for a link that is not signed right or has expired — the same, whether or not
   * the file exists; 404 for a file that does not exist. An upload must declare its
   * length (411, as S3), and it must be the link's size: 413 if larger, 400 if smaller.
   * Register it for `checkContinue` too, so that an upload refused on its headers is
   * refused before the client sends the body.
   *
   * A page in a browser may use the links too (the app run as a web page): every answer
   * allows any origin, and a preflight (OPTIONS) is answered. That gives away nothing — a
   * link is all it takes to use it, wherever it is used from, and no cookie is involved.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const fileId = url.pathname.slice(FILES_PATH.length);
      if (!url.pathname.startsWith(FILES_PATH) || !isFileId(fileId)) return reply(res, 404, 'no such file');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, PUT',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600',
        });
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'PUT') {
        res.setHeader('Allow', 'GET, PUT');
        return reply(res, 405, 'a file link is for GET or PUT');
      }
      const link = this.verify(req.method, fileId, url.searchParams);
      if (link === 'invalid') return reply(res, 403, 'invalid link');
      if (link === 'expired') return reply(res, 403, 'link expired');
      if (req.method === 'GET') return await this.download(fileId, res);
      return await this.upload(req, res, fileId, link.size!);
    } catch (error) {
      if (!res.headersSent) reply(res, 500, 'could not handle the file');
      else res.destroy(error instanceof Error ? error : undefined);
    }
  }

  private path(fileId: string): string {
    return join(this.root, fileId);
  }

  private sign(method: Method, fileId: string, expiresAt: number, size?: number): string {
    const signed = ['tc-files-v1', method, `${FILES_PATH}${fileId}`, expiresAt, size ?? ''].join('\n');
    return createHmac('sha256', this.key).update(signed).digest('base64url');
  }

  /** The link's size, to upload, if it is signed right and still valid. */
  private verify(method: Method, fileId: string, params: URLSearchParams): { size?: number } | 'invalid' | 'expired' {
    const expires = params.get('expires') ?? '';
    const sizeParam = method === 'PUT' ? (params.get('size') ?? '') : undefined;
    if (!/^\d{1,12}$/.test(expires)) return 'invalid';
    if (sizeParam !== undefined && !/^\d{1,16}$/.test(sizeParam)) return 'invalid';
    const size = sizeParam === undefined ? undefined : Number(sizeParam);
    const expected = Buffer.from(this.sign(method, fileId, Number(expires), size));
    const given = Buffer.from(params.get('signature') ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
    // Like everything else with an expiry here: refused from `expires` on (D8).
    if (Number(expires) <= this.now()) return 'expired';
    return { size };
  }

  private async download(fileId: string, res: ServerResponse): Promise<void> {
    let handle: FileHandle;
    try {
      // Opened before anything is sent: a file deleted now is still sent whole.
      handle = await open(this.path(fileId), 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reply(res, 404, 'no such file');
      throw error;
    }
    try {
      const { size } = await handle.stat();
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
      await pipeline(handle.createReadStream(), res);
    } catch {
      // The client went away mid-download; nothing to tell it.
    } finally {
      await handle.close().catch(() => {});
    }
  }

  private async upload(req: IncomingMessage, res: ServerResponse, fileId: string, size: number): Promise<void> {
    // Refused on the headers alone, before the body is sent.
    const declared = req.headers['content-length'];
    if (declared === undefined) return reply(res, 411, 'the length must be declared');
    if (Number(declared) > size) return reply(res, 413, `larger than the link's ${size} bytes`);
    if (Number(declared) < size) return reply(res, 400, `smaller than the link's ${size} bytes`);
    if (/100-continue/i.test(req.headers.expect ?? '')) res.writeContinue();

    // Written aside, then renamed: a file is either all there or not there, and a refused
    // or interrupted upload leaves nothing behind. The dot keeps it from ever being an id.
    const temporary = join(this.root, `.upload-${randomBytes(12).toString('base64url')}`);
    const outcome = await receive(req, await open(temporary, 'wx', 0o600), size).catch(async (error) => {
      await rm(temporary, { force: true });
      throw error;
    });
    if (outcome !== 'complete') {
      await rm(temporary, { force: true });
      if (outcome === 'too_large') reply(res, 413, `larger than the link's ${size} bytes`);
      return;
    }
    await rename(temporary, this.path(fileId));
    reply(res, 200, 'stored');
  }
}

/**
 * Writes the request body to `handle`, up to `maxBytes`, and closes it. Stops reading as
 * soon as the body goes over, whatever was declared: a second line of defence.
 */
async function receive(
  req: IncomingMessage,
  handle: FileHandle,
  maxBytes: number,
): Promise<'complete' | 'too_large' | 'aborted'> {
  const out = handle.createWriteStream();
  const closed = new Promise<void>((resolve) => out.once('close', resolve));
  const outcome = await new Promise<'complete' | 'too_large' | 'aborted'>((resolve, reject) => {
    let received = 0;
    const onData = (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.off('data', onData);
        req.pause();
        resolve('too_large');
      } else if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    };
    req.on('data', onData);
    req.once('end', () => resolve('complete'));
    // 'end' comes first when the whole body was read; a close without it is a client gone.
    req.once('close', () => {
      if (!req.readableEnded) resolve('aborted');
    });
    req.once('error', () => resolve('aborted'));
    out.once('error', reject);
  });
  if (outcome === 'complete') {
    out.end();
    await finished(out);
  } else {
    out.destroy();
  }
  await closed;
  return outcome;
}

/** Refusals close the connection: the client may still be sending a body nobody reads. */
function reply(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...(status >= 400 && { Connection: 'close' }),
  });
  res.end(`${text}\n`);
}

/**
 * The key in `path`, made on first use. Created whole or not at all — written aside,
 * then hard-linked into place, which fails if another process got there first — so a
 * server and a `file-links` started together end up with the same key.
 */
function signingKey(path: string): Buffer {
  const aside = `${path}.${randomBytes(6).toString('hex')}`;
  writeFileSync(aside, randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 });
  try {
    linkSync(aside, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(aside, { force: true });
  }
  const key = readFileSync(path);
  if (key.length !== KEY_BYTES) throw new Error(`${path} is not a signing key; delete it and a new one is made`);
  return key;
}
