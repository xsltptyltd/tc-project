// Sending and receiving a file held in memory (design/DECISIONS.md D22–D24): the six
// steps of D23 in their order, for an app that has the file's bytes — the phone, a
// browser. Nothing here depends on a platform: the bytes come and go as Uint8Arrays, and
// the upload and download are a `fetch`, the app's own if the platform's is not enough.
//
// Whole files in memory, so only small ones: FILE_IN_MEMORY_MAX_BYTES. The CLI streams
// files of any size instead (cli/src/file-transfer.ts).
import { decryptFile, encryptedFileSize, encryptFile, newFileKey } from 'tc-crypto';
import type { DeviceId, FileAttachment, GroupRef } from 'tc-protocol';
import type { GroupSendReceipt, TcClient } from './index';

/** The largest file sent or received this way: it is held whole in memory, twice. */
export const FILE_IN_MEMORY_MAX_BYTES = 25 * 1024 * 1024;

/** A file could not be sent or received, for a reason to tell the person. */
export class FileTransferError extends Error {}

/** The part of `fetch` used here; pass the platform's own if the global one cannot carry bytes. */
export type Fetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array },
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface FileToSend {
  bytes: Uint8Array;
  /** The sender's name for it. The receiver must not trust it as a path: `safeFileName`. */
  name?: string;
  /** a media type, such as image/png */
  type?: string;
}

export interface SentFile {
  attachment: FileAttachment;
  /** The message that carried the file to each receiver, in the order they were given. */
  messageIds: string[];
}

/**
 * Encrypts `file` once with a new key, uploads it once, and sends each of `to` a message
 * carrying it — `text`, and the file's id, key and check value. Resolves what was sent,
 * and the id of the message that carried it to each of `to`, in that order: what a read
 * receipt, or a file receipt, from that receiver will name (D26).
 * Nothing is uploaded unless every receiver is a contact (D19, D20).
 */
export async function sendFileBytes(
  client: TcClient,
  to: DeviceId[],
  file: FileToSend,
  text = '',
  fetchWith: Fetch = fetch as Fetch,
  /** the group the file is said in, if any (D29): each message says so */
  group?: GroupRef,
): Promise<SentFile> {
  if (file.bytes.length > FILE_IN_MEMORY_MAX_BYTES) throw tooLarge(file.bytes.length);
  // Encrypted before the link is asked for: the link's two minutes are for the upload.
  const key = newFileKey();
  const pieces: Uint8Array[] = [];
  const { check } = await encryptFile([file.bytes], key, (piece) => void pieces.push(piece));
  const encrypted = concat(pieces);
  if (encrypted.length !== encryptedFileSize(file.bytes.length)) throw new Error('the encrypted size is not the one expected');

  const link = await client.uploadLink(to, encrypted.length);
  const response = await fetchWith(link.url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encrypted,
  });
  if (!response.ok) throw new FileTransferError(`the upload was refused: ${response.status}`);

  const attachment: FileAttachment = {
    id: link.fileId,
    key,
    check,
    size: file.bytes.length,
    ...(file.name && { name: file.name }),
    ...(file.type && { type: file.type }),
  };
  // The key to each receiver in a message of its own; the file is not encrypted again.
  const messageIds: string[] = [];
  for (const receiver of to) messageIds.push((await client.send(receiver, text, attachment, group)).messageId);
  return { attachment, messageIds };
}

/**
 * Shares a file with everyone else in the group `ref` (D23, D24, D29): **encrypted once, with one key
 * for all, and uploaded once.** The key goes to each member in a message of its own, encrypted for that
 * member, saying which group it was said in; each member downloads the same bytes, with a grant of its
 * own. The file is not encrypted for each member: that is what a key in a message is for.
 *
 * A member the backend does not have as a contact (D19) does not stop the others: it is left out, and
 * the receipt says so (`failed`). Resolves what was sent, and the receipt of the messages: who got the
 * key, and who did not. Rejects with `GroupRefused` if there is nobody to send to.
 */
export async function sendFileToGroup(
  client: TcClient,
  ref: GroupRef,
  file: FileToSend,
  text = '',
  fetchWith: Fetch = fetch as Fetch,
): Promise<{ attachment: FileAttachment; receipt: GroupSendReceipt }> {
  if (file.bytes.length > FILE_IN_MEMORY_MAX_BYTES) throw tooLarge(file.bytes.length);
  const key = newFileKey();
  const pieces: Uint8Array[] = [];
  const { check } = await encryptFile([file.bytes], key, (piece) => void pieces.push(piece));
  const encrypted = concat(pieces);
  if (encrypted.length !== encryptedFileSize(file.bytes.length)) throw new Error('the encrypted size is not the one expected');

  const { link, skipped } = await client.groupUploadLink(ref, encrypted.length);
  const response = await fetchWith(link.url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encrypted,
  });
  if (!response.ok) throw new FileTransferError(`the upload was refused: ${response.status}`);

  const attachment: FileAttachment = {
    id: link.fileId,
    key,
    check,
    size: file.bytes.length,
    ...(file.name && { name: file.name }),
    ...(file.type && { type: file.type }),
  };
  const receipt = await client.sendToGroup(ref, text, attachment, { skip: skipped.map((m) => m.deviceId) });
  return { attachment, receipt };
}

/**
 * Gets the file a message carries: a download link, the download, verified and decrypted;
 * then this device tells the backend it has it (D24). Rejects — having acknowledged
 * nothing — if the file cannot be had or does not verify (tc-crypto's `FileRejected`).
 *
 * A file too large for memory is refused before a link is asked for: a receiver is given
 * only a few links for one file (D27).
 */
export async function receiveFileBytes(
  client: TcClient,
  file: FileAttachment,
  fetchWith: Fetch = fetch as Fetch,
): Promise<Uint8Array> {
  if (file.size > FILE_IN_MEMORY_MAX_BYTES) throw tooLarge(file.size);
  const link = await client.downloadLink(file.id);
  // What the sender could upload at most, whatever its message says of the size.
  if (link.size > encryptedFileSize(FILE_IN_MEMORY_MAX_BYTES)) throw tooLarge(link.size);
  const response = await fetchWith(link.url);
  if (!response.ok) {
    throw new FileTransferError(
      response.status === 404 ? 'the file is not there: not uploaded yet, or already gone' : `the download was refused: ${response.status}`,
    );
  }
  const encrypted = new Uint8Array(await response.arrayBuffer());
  const pieces: Uint8Array[] = [];
  await decryptFile([encrypted], file, (piece) => void pieces.push(piece));
  await client.acknowledgeFile(file.id);
  return concat(pieces);
}

/**
 * A name to keep a received file under: the sender's name for it as a plain file name,
 * never a path — no separators, no control characters, no leading dot, not too long.
 */
export function safeFileName(name: string | undefined, fileId: string): string {
  const cleaned = (name ?? '')
    .replace(/[/\\:]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  if (!cleaned) return `file-${fileId.slice(0, 8)}`;
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const extension = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : '';
  return cleaned.slice(0, 120 - extension.length) + extension;
}

const tooLarge = (bytes: number) =>
  new FileTransferError(
    `too large for this app: ${Math.ceil(bytes / (1024 * 1024))} MB, and it takes ${FILE_IN_MEMORY_MAX_BYTES / (1024 * 1024)} MB at most`,
  );

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
