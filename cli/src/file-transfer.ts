// Sending and receiving a file as part of a message (design/DECISIONS.md D22–D24), for
// `cli send-file` and `cli chat`: the six steps of D23, done for the person.
//
// Sending: the file is encrypted with a new key as it is read, straight into the upload —
// nothing is written to disk on the way — once, however many receive it; then each
// receiver gets a message carrying the file's id, key and check value.
// Receiving: download, verify, decrypt into a file of its own, then tell the backend this
// device has it, so that it gets no link for it again (D24).
import { createReadStream } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage as HttpResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { encryptedFileSize, encryptFile, newFileKey, type Source } from 'tc-crypto';
import type { GroupSendReceipt, IncomingMessage, TcClient } from 'tc-client';
import { FILE_MAX_BYTES, type DeviceId, type FileAttachment, type GroupRef } from 'tc-protocol';
import { decryptToFile, FileCommandError } from './file-crypto';

/** A few common types, from the name's extension; the receiver only shows it. */
const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

export function typeOf(name: string): string | undefined {
  return TYPES[extname(name).toLowerCase()];
}

/**
 * Encrypts the file at `path` once, uploads it once, and sends each of `to` a message
 * carrying it — `text`, and the file's id, key and check value. Resolves what was sent,
 * and the id of each message, in the order of `to`.
 */
export async function sendFile(
  client: TcClient,
  to: DeviceId[],
  path: string,
  text = '',
  /** the group it is said in, if any (D29): each message says so */
  group?: GroupRef,
): Promise<{ attachment: FileAttachment; encryptedSize: number; messageIds: string[] }> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new FileCommandError(`${path}: no such file`);
  const encryptedSize = encryptedFileSize(info.size);
  if (encryptedSize > FILE_MAX_BYTES) throw new FileCommandError(`${path} is too large: at most ${FILE_MAX_BYTES} bytes, encrypted`);

  const link = await client.uploadLink(to, encryptedSize);
  const key = newFileKey();
  const { check } = await uploadEncrypted(link.url, createReadStream(path), key, encryptedSize);
  const name = basename(path);
  const type = typeOf(name);
  const attachment: FileAttachment = { id: link.fileId, key, check, size: info.size, name, ...(type && { type }) };
  // The key to each receiver in a message of its own: cheap — the file is not encrypted
  // again, whoever it is for.
  const messageIds: string[] = [];
  for (const receiver of to) messageIds.push((await client.send(receiver, text, attachment, group)).messageId);
  return { attachment, encryptedSize, messageIds };
}

/**
 * Shares the file at `path` with everyone else in the group `ref` (D23, D24, D29): encrypted once, as it
 * is read, with **one key for all**, and uploaded once; then each member is sent a message carrying the
 * file's id, key and check value — encrypted for that member, and saying which group it was said in. The
 * file is never encrypted for each member. A member the backend does not have as a contact does not stop
 * the others: it is left out, and the receipt says so (`failed`). Rejects with `GroupRefused` if there is
 * nobody to send to.
 */
export async function sendFileToGroup(
  client: TcClient,
  ref: GroupRef,
  path: string,
  text = '',
): Promise<{ attachment: FileAttachment; encryptedSize: number; receipt: GroupSendReceipt }> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new FileCommandError(`${path}: no such file`);
  const encryptedSize = encryptedFileSize(info.size);
  if (encryptedSize > FILE_MAX_BYTES) throw new FileCommandError(`${path} is too large: at most ${FILE_MAX_BYTES} bytes, encrypted`);

  const { link, skipped } = await client.groupUploadLink(ref, encryptedSize);
  const key = newFileKey();
  const { check } = await uploadEncrypted(link.url, createReadStream(path), key, encryptedSize);
  const name = basename(path);
  const type = typeOf(name);
  const attachment: FileAttachment = { id: link.fileId, key, check, size: info.size, name, ...(type && { type }) };
  const receipt = await client.sendToGroup(ref, text, attachment, { skip: skipped.map((m) => m.deviceId) });
  return { attachment, encryptedSize, receipt };
}

/**
 * Encrypts `source` with `key` as it is read, and PUTs it to `url`. The size is declared
 * up front, as S3 requires: `encryptedFileSize` of the file.
 */
export async function uploadEncrypted(
  url: string,
  source: Source,
  key: string,
  encryptedSize: number,
): Promise<{ check: string }> {
  const target = new URL(url);
  const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
    method: 'PUT',
    headers: { 'Content-Length': encryptedSize, 'Content-Type': 'application/octet-stream' },
  });
  // The server may answer — and refuse — before everything is sent.
  const answered = new Promise<HttpResponse>((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
  });
  const failed = answered.then(() => {
    throw new FileCommandError('the upload was refused before it was complete');
  });
  failed.catch(() => {});
  const write = async (bytes: Uint8Array) => {
    if (request.write(bytes)) return;
    await Promise.race([new Promise<void>((resolve) => request.once('drain', () => resolve())), failed]);
  };
  const { check } = await encryptFile(source, key, write);
  request.end();
  const response = await answered;
  response.resume();
  if (response.statusCode !== 200) throw new FileCommandError(`the upload was refused: ${response.statusCode}`);
  return { check };
}

/**
 * A name to save a received file under, in a folder of its own: the sender's name for it
 * as a plain file name, never a path — no separators, no leading dot, not too long.
 */
export function safeFileName(name: string | undefined, fileId: string): string {
  const cleaned = (name ?? '')
    .replace(/[/\\]/g, '_')
    // No control characters: the protocol refuses them already; a second line of defence.
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  if (!cleaned) return `file-${fileId.slice(0, 8)}`;
  if (cleaned.length <= 120) return cleaned;
  const extension = extname(cleaned).slice(0, 16);
  return cleaned.slice(0, 120 - extension.length) + extension;
}

/** `dir/name`, or `dir/name (2)`, `(3)`… — the first that does not exist yet. */
export async function freePath(dir: string, name: string): Promise<string> {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let n = 1; ; n++) {
    const candidate = join(dir, n === 1 ? name : `${stem} (${n})${extension}`);
    try {
      await access(candidate);
    } catch {
      return candidate;
    }
  }
}

/**
 * Gets the file a message carries: a download link, the download, verified and decrypted
 * into `dir`; then this device tells the backend it has it (D24). Rejects — having kept
 * nothing and acknowledged nothing — if the file cannot be had or does not verify.
 */
export async function receiveFile(
  client: TcClient,
  message: IncomingMessage,
  dir: string,
): Promise<{ path: string; size: number }> {
  const { file } = message;
  if (!file) throw new Error('that message carries no file');
  const link = await client.downloadLink(file.id);
  const response = await fetch(link.url);
  if (!response.ok || !response.body) {
    throw new FileCommandError(response.status === 404 ? 'the file is no longer there' : `download refused: ${response.status}`);
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = await freePath(dir, safeFileName(file.name, file.id));
  const { size } = await decryptToFile(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), path, file);
  await client.acknowledgeFile(file.id);
  return { path, size };
}
