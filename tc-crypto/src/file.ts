// Encrypting a file (design/DECISIONS.md D23).
//
// Not with the device keys, as messages are: a message is small, so sending it to many is
// one cheap encryption each, but a file is encrypted once, with a random key of its own,
// so the same encrypted file can go to any number of people — each is given the key in
// an ordinary encrypted message.
//
// In pieces, so a file of any size is never held whole in memory. An encrypted file is:
//
//   header   "TCF1" ‖ a random 16-byte nonce prefix                          20 bytes
//   piece i  secretbox(plaintext piece i, key, prefix ‖ i ‖ last)   16 + up to 64 KiB
//
// Every piece but the last holds exactly 64 KiB of the file; the last holds the rest,
// from 0 to 64 KiB. Each is NaCl's secretbox (XSalsa20-Poly1305: libsodium's
// crypto_secretbox_easy), whose 24-byte nonce is the prefix, the piece's number (7 bytes,
// big-endian) and a flag: 1 on the last piece, 0 on the others. This is the STREAM
// construction (Hoang, Reyhanitabar, Rogaway, Vizár, 2015): a piece altered, moved,
// dropped, repeated or cut short does not open, and nor does the file cut at a piece's end
// — its new last piece was sealed as "not last".
//
// The check value is for what those cannot catch. Anyone with the key can seal pieces —
// in a group, every member — so the pieces alone do not say which file the sender
// encrypted. The check does: a SHA-512 chain over the encrypted file, sent with the key in
// the sender's own message. No other file has the same check.
//
//   H₀ = SHA-512("tc-file-check-v1" ‖ header)
//   Hᵢ = SHA-512(Hᵢ₋₁ ‖ sealed piece i)
//   check = the first 32 bytes of the last H
//
// A chain because TweetNaCl hashes in one go: one link per piece keeps memory flat. Two
// files with the same check would mean a SHA-512 collision at some link.
// test/libsodium-compat.test.ts opens a file with libsodium alone.
import nacl from 'tweetnacl';
import { fromBase64Url, toBase64Url, utf8Encode } from './encoding';

/** Bytes of the file in each piece but the last. */
export const FILE_PIECE_BYTES = 64 * 1024;
/** What secretbox adds to each piece: its Poly1305 tag. */
export const FILE_TAG_BYTES = nacl.secretbox.overheadLength;
const MAGIC = utf8Encode('TCF1');
const PREFIX_BYTES = 16;
/** "TCF1" and the nonce prefix. */
export const FILE_HEADER_BYTES = MAGIC.length + PREFIX_BYTES;
const SEALED_PIECE_BYTES = FILE_PIECE_BYTES + FILE_TAG_BYTES;
const KEY_BYTES = nacl.secretbox.keyLength;
const CHECK_BYTES = 32;
const CHECK_CONTEXT = utf8Encode('tc-file-check-v1');

/** The file was altered, cut short, lengthened, or is not the one the key and check are for. */
export class FileRejected extends Error {
  constructor(reason: string) {
    super(`file rejected: ${reason}`);
  }
}

/** What the receiver needs, besides the encrypted file: both travel in a message. */
export interface FileSecrets {
  /** 32 random bytes, base64url. Whoever has it, and the encrypted file, can read the file. */
  key: string;
  /** 32 bytes, base64url: says which encrypted file the key is for. */
  check: string;
}

/** A new key for one file. Never use it for another. */
export function newFileKey(): string {
  return toBase64Url(nacl.randomBytes(KEY_BYTES));
}

/** True for 32 bytes in canonical base64url: a file key, or a check value. */
export function isFileKey(value: string): boolean {
  return decodes32(value);
}
export const isFileCheck = isFileKey;

/** How big the encrypted file is, for a file of `plainBytes`: what to ask an upload link for. */
export function encryptedFileSize(plainBytes: number): number {
  if (!Number.isSafeInteger(plainBytes) || plainBytes < 0) throw new RangeError('not a size');
  const pieces = Math.max(1, Math.ceil(plainBytes / FILE_PIECE_BYTES));
  return FILE_HEADER_BYTES + pieces * FILE_TAG_BYTES + plainBytes;
}

/** Where the bytes go, piece by piece; awaited, so a slow writer slows the reading. */
export type Sink = (bytes: Uint8Array) => void | Promise<void>;
/** Where they come from, cut up any way: a Node stream, an array of pieces, a generator. */
export type Source = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/**
 * Encrypts a file with `key`, reading it from `source` a little at a time, however it
 * comes cut up, and passing the encrypted file to `sink` as it goes. Resolves the check
 * value, and both sizes.
 */
export async function encryptFile(
  source: Source,
  key: string,
  sink: Sink,
): Promise<{ check: string; size: number; encryptedSize: number }> {
  const keyBytes = bytes32(key, 'not a file key');
  const header = concat(MAGIC, nacl.randomBytes(PREFIX_BYTES));
  const nonces = new Nonces(header);
  const chain = new Chain(header);
  await sink(header);
  let size = 0;
  let encryptedSize = header.length;
  const seal = async (piece: Uint8Array, last: boolean) => {
    const sealed = nacl.secretbox(piece, nonces.next(last), keyBytes);
    chain.add(sealed);
    size += piece.length;
    encryptedSize += sealed.length;
    await sink(sealed);
  };
  const queue = new ByteQueue();
  for await (const data of source) {
    queue.push(data);
    // More than a piece: this one is not the last.
    while (queue.length > FILE_PIECE_BYTES) await seal(queue.take(FILE_PIECE_BYTES), false);
  }
  await seal(queue.take(queue.length), true); // 0 to 64 KiB: an empty file is one empty piece
  return { check: chain.value(), size, encryptedSize };
}

/**
 * Decrypts a file encrypted by `encryptFile`, reading it from `source` and passing the
 * file to `sink` as it goes. Each piece is checked before it is passed on; the check
 * value, only once the whole file has been read — before the last piece is passed on.
 * Rejects with `FileRejected` at the first thing wrong: so until this resolves, what the
 * sink was given is not the file, and must be thrown away (write it aside, keep it only
 * if this resolves). Resolves the file's size.
 */
export async function decryptFile(
  source: Source,
  { key, check }: FileSecrets,
  sink: Sink,
): Promise<{ size: number }> {
  const keyBytes = bytes32(key, 'not a file key');
  const expected = bytes32(check, 'not a check value');
  let nonces: Nonces | undefined;
  let chain: Chain | undefined;
  let size = 0;
  const open = (sealed: Uint8Array, last: boolean) => {
    const piece = nacl.secretbox.open(sealed, nonces!.next(last), keyBytes);
    // Not told apart: an altered piece, one out of place, a cut, or another key.
    if (!piece) throw new FileRejected('a piece was altered, moved or cut off, or the key is not this file’s');
    chain!.add(sealed);
    size += piece.length;
    return piece;
  };
  const queue = new ByteQueue();
  for await (const data of source) {
    queue.push(data);
    if (!nonces) {
      if (queue.length < FILE_HEADER_BYTES) continue;
      const header = queue.take(FILE_HEADER_BYTES);
      if (!nacl.verify(header.subarray(0, MAGIC.length), MAGIC)) throw new FileRejected('not an encrypted file');
      nonces = new Nonces(header);
      chain = new Chain(header);
    }
    while (queue.length > SEALED_PIECE_BYTES) await sink(open(queue.take(SEALED_PIECE_BYTES), false));
  }
  if (!nonces) throw new FileRejected('too short to be an encrypted file');
  if (queue.length < FILE_TAG_BYTES) throw new FileRejected('cut short');
  const last = open(queue.take(queue.length), true);
  // The whole file is known now: the last piece is passed on only if it is the sender's.
  if (!nacl.verify(fromBase64Url(chain!.value()), expected)) {
    throw new FileRejected('it is not the file the check value is for');
  }
  await sink(last);
  return { size };
}

/** prefix ‖ piece number (7 bytes, big-endian) ‖ 1 if last, else 0 */
class Nonces {
  private readonly prefix: Uint8Array;
  private counter = 0;
  private ended = false;

  constructor(header: Uint8Array) {
    this.prefix = header.slice(MAGIC.length, FILE_HEADER_BYTES);
  }

  next(last: boolean): Uint8Array {
    if (this.ended) throw new Error('no piece comes after the last');
    const nonce = new Uint8Array(nacl.secretbox.nonceLength);
    nonce.set(this.prefix);
    let n = this.counter++;
    // 7 bytes: far more pieces than a file can have (5 GiB is 81,920 of them).
    for (let i = PREFIX_BYTES + 6; i >= PREFIX_BYTES; i--, n = Math.floor(n / 256)) nonce[i] = n % 256;
    nonce[nacl.secretbox.nonceLength - 1] = last ? 1 : 0;
    this.ended = last;
    return nonce;
  }
}

/** The check value's hash chain, one link per sealed piece. */
class Chain {
  private state: Uint8Array;

  constructor(header: Uint8Array) {
    this.state = nacl.hash(concat(CHECK_CONTEXT, header));
  }

  add(sealed: Uint8Array): void {
    this.state = nacl.hash(concat(this.state, sealed));
  }

  value(): string {
    return toBase64Url(this.state.subarray(0, CHECK_BYTES));
  }
}

/** Bytes in arrival order, taken out in pieces of any size. */
class ByteQueue {
  private parts: Uint8Array[] = [];
  // Parts before this one are used up. An index rather than shift(), which is linear:
  // a source handing over a byte at a time would make every piece quadratic.
  private head = 0;
  length = 0;

  push(data: Uint8Array): void {
    if (data.length === 0) return;
    // A copy: the source may reuse its buffer for what comes next.
    this.parts.push(data.slice());
    this.length += data.length;
  }

  take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const part = this.parts[this.head]!;
      const used = Math.min(part.length, n - filled);
      out.set(part.subarray(0, used), filled);
      filled += used;
      if (used === part.length) this.head++;
      else this.parts[this.head] = part.subarray(used);
    }
    this.length -= n;
    if (this.head > 1024 || this.head === this.parts.length) {
      this.parts = this.parts.slice(this.head);
      this.head = 0;
    }
    return out;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function decodes32(value: string): boolean {
  try {
    const bytes = fromBase64Url(value);
    return bytes.length === 32 && toBase64Url(bytes) === value;
  } catch {
    return false;
  }
}

function bytes32(value: string, message: string): Uint8Array {
  if (!decodes32(value)) throw new RangeError(message);
  return fromBase64Url(value);
}
