// Files encrypted with a key of their own, in pieces (D23): what comes out is the file,
// and anything done to the encrypted file on the way is caught.
import nacl from 'tweetnacl';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  decryptFile,
  encryptedFileSize,
  encryptFile,
  FILE_HEADER_BYTES,
  FILE_PIECE_BYTES,
  FILE_TAG_BYTES,
  FileRejected,
  init,
  isFileCheck,
  isFileKey,
  newFileKey,
} from '../src';

const PIECE = FILE_PIECE_BYTES;
const SEALED = FILE_PIECE_BYTES + FILE_TAG_BYTES;

beforeAll(() => init());

/** A file: bytes of every value, in no obvious order. */
function plainFile(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 131 + seed * 17 + (i >> 8)) % 256;
  return bytes;
}

/**
 * The same bytes. Not toEqual, whose element-by-element walk takes seconds on a file of a
 * few pieces; the first difference is reported instead.
 */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array, label?: string): void {
  const length = Math.min(actual.length, expected.length);
  let at = 0;
  while (at < length && actual[at] === expected[at]) at++;
  expect({ length: actual.length, firstDifference: at === length ? -1 : at }, label).toEqual({
    length: expected.length,
    firstDifference: -1,
  });
}

/** `bytes`, arriving cut in pieces of the given sizes, over and over. */
async function* arriving(bytes: Uint8Array, cuts: number[] = [bytes.length || 1]): AsyncGenerator<Uint8Array> {
  let offset = 0;
  for (let i = 0; offset < bytes.length; i++) {
    const size = cuts[i % cuts.length]!;
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function encrypt(plain: Uint8Array, key = newFileKey(), cuts?: number[]) {
  const out: Uint8Array[] = [];
  const result = await encryptFile(arriving(plain, cuts), key, (bytes) => void out.push(bytes));
  return { key, encrypted: joined(out), ...result };
}

/** Decrypts; resolves the file, or rejects — and says what the sink had been given. */
async function decrypt(encrypted: Uint8Array, secrets: { key: string; check: string }, cuts?: number[]) {
  const out: Uint8Array[] = [];
  await decryptFile(arriving(encrypted, cuts), secrets, (bytes) => void out.push(bytes));
  return joined(out);
}

/** The encrypted file with one bit flipped at `offset`. */
function flipped(encrypted: Uint8Array, offset: number): Uint8Array {
  const copy = encrypted.slice();
  copy[offset]! ^= 1;
  return copy;
}

describe('a file encrypted with its own key', () => {
  it.each([
    ['empty', 0],
    ['of one byte', 1],
    ['a byte short of a piece', PIECE - 1],
    ['of exactly one piece', PIECE],
    ['a byte over a piece', PIECE + 1],
    ['of exactly three pieces', 3 * PIECE],
    ['of three pieces and a bit', 3 * PIECE + 17],
  ])('comes back exactly as it was: %s', async (_label, length) => {
    const plain = plainFile(length);
    const sealed = await encrypt(plain);
    expect(sealed.size).toBe(length);
    expectSameBytes(await decrypt(sealed.encrypted, sealed), plain);
  });

  it('comes back the same however the file and the encrypted file arrive cut up', async () => {
    const plain = plainFile(2 * PIECE + 1000);
    for (const cuts of [[7, 4093], [PIECE], [PIECE + 1], [3 * PIECE], [SEALED - 1, 2]]) {
      const sealed = await encrypt(plain, newFileKey(), cuts);
      expectSameBytes(await decrypt(sealed.encrypted, sealed, cuts), plain, `cut in ${cuts}`);
    }
  });

  it('comes back the same arriving a byte at a time, across the header and a piece’s end', async () => {
    const plain = plainFile(PIECE + 100);
    const sealed = await encrypt(plain, newFileKey(), [1]);
    expectSameBytes(await decrypt(sealed.encrypted, sealed, [1]), plain);
  });

  it('is the size encryptedFileSize says, for any size of file', async () => {
    for (const length of [0, 1, PIECE - 1, PIECE, PIECE + 1, 5 * PIECE + 3]) {
      const sealed = await encrypt(plainFile(length));
      expect(sealed.encrypted.length).toBe(encryptedFileSize(length));
      expect(sealed.encryptedSize).toBe(encryptedFileSize(length));
    }
    expect(encryptedFileSize(0)).toBe(FILE_HEADER_BYTES + FILE_TAG_BYTES); // one empty piece
    expect(encryptedFileSize(PIECE)).toBe(FILE_HEADER_BYTES + FILE_TAG_BYTES + PIECE);
    expect(encryptedFileSize(PIECE + 1)).toBe(FILE_HEADER_BYTES + 2 * FILE_TAG_BYTES + PIECE + 1);
  });

  it('shows nothing of the file: no run of it appears in what is encrypted', async () => {
    const plain = new Uint8Array(3 * PIECE).fill(0x41); // "AAAA…"
    const { encrypted } = await encrypt(plain);
    const text = Array.from(encrypted.subarray(FILE_HEADER_BYTES), (b) => String.fromCharCode(b)).join('');
    expect(text).not.toContain('AAAAAAAA');
  });

  it('is never the same twice, even with the same key: a new nonce prefix each time', async () => {
    const plain = plainFile(1000);
    const key = newFileKey();
    const [a, b] = [await encrypt(plain, key), await encrypt(plain, key)];
    expect(a.encrypted).not.toEqual(b.encrypted);
    expect(a.check).not.toBe(b.check);
  });

  it('passes the encrypted file on as it reads, not all at the end', async () => {
    let read = 0;
    let readWhenFirstWritten = -1;
    async function* slowly() {
      for (let i = 0; i < 10; i++) {
        read++;
        yield plainFile(PIECE, i);
      }
    }
    await encryptFile(slowly(), newFileKey(), (bytes) => {
      if (bytes.length > FILE_HEADER_BYTES && readWhenFirstWritten === -1) readWhenFirstWritten = read;
    });
    // The first piece went out long before the tenth was read.
    expect(readWhenFirstWritten).toBeLessThanOrEqual(2);
  });
});

describe('keys and check values', () => {
  it('are 32 random bytes, base64url, a new key every time', () => {
    const keys = new Set(Array.from({ length: 100 }, newFileKey));
    expect(keys.size).toBe(100);
    for (const key of keys) expect(isFileKey(key)).toBe(true);
  });

  it('are refused if they are anything else', async () => {
    for (const bad of ['', 'short', 'A'.repeat(44), '!'.repeat(43), `${newFileKey().slice(0, 42)}B`]) {
      expect(isFileKey(bad), bad).toBe(false);
      await expect(encryptFile(arriving(plainFile(1)), bad, () => {})).rejects.toThrow('not a file key');
    }
    const sealed = await encrypt(plainFile(10));
    await expect(decrypt(sealed.encrypted, { key: sealed.key, check: 'nope' })).rejects.toThrow('not a check value');
    expect(isFileCheck(sealed.check)).toBe(true);
  });
});

describe('what is caught', () => {
  const sample = async () => {
    const plain = plainFile(3 * PIECE + 500);
    const sealed = await encrypt(plain);
    // Where things are: the header, then 3 full pieces and a last one of 500 bytes.
    const pieceAt = (i: number) => FILE_HEADER_BYTES + i * SEALED;
    return { plain, sealed, pieceAt };
  };
  const rejected = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(FileRejected);

  it('a single bit flipped anywhere: the header, any piece, any tag', async () => {
    const { sealed, pieceAt } = await sample();
    const places = [
      0, // the magic
      FILE_HEADER_BYTES - 1, // the nonce prefix
      pieceAt(0), // the first tag
      pieceAt(0) + FILE_TAG_BYTES + 5, // inside the first piece
      pieceAt(2) + 1000, // a piece in the middle
      sealed.encrypted.length - 1, // the very last byte
    ];
    for (const offset of places) await rejected(decrypt(flipped(sealed.encrypted, offset), sealed));
  });

  it('pieces swapped', async () => {
    const { sealed, pieceAt } = await sample();
    const e = sealed.encrypted;
    const swapped = joined([e.subarray(0, pieceAt(0)), e.subarray(pieceAt(1), pieceAt(2)), e.subarray(pieceAt(0), pieceAt(1)), e.subarray(pieceAt(2))]);
    await rejected(decrypt(swapped, sealed));
  });

  it('a piece repeated', async () => {
    const { sealed, pieceAt } = await sample();
    const e = sealed.encrypted;
    await rejected(decrypt(joined([e.subarray(0, pieceAt(1)), e.subarray(pieceAt(0), pieceAt(1)), e.subarray(pieceAt(1))]), sealed));
  });

  it('the file cut short: at a piece’s end, in the middle of one, down to the header, to nothing', async () => {
    const { sealed, pieceAt } = await sample();
    const e = sealed.encrypted;
    for (const end of [pieceAt(3), pieceAt(1), pieceAt(2) + 100, e.length - 1, FILE_HEADER_BYTES + 3, FILE_HEADER_BYTES, 5, 0]) {
      await rejected(decrypt(e.subarray(0, end), sealed));
    }
  });

  it('the file lengthened: a byte, or a whole piece, added at the end', async () => {
    const { sealed, pieceAt } = await sample();
    const e = sealed.encrypted;
    await rejected(decrypt(joined([e, new Uint8Array([0])]), sealed));
    await rejected(decrypt(joined([e, e.subarray(pieceAt(0), pieceAt(1))]), sealed));
  });

  it('another key', async () => {
    const { sealed } = await sample();
    await rejected(decrypt(sealed.encrypted, { key: newFileKey(), check: sealed.check }));
  });

  it('another file for the same key and check: made by anyone with the key — in a group, any member', async () => {
    // Every piece of the substitute opens with the key: only the check value can tell.
    const { sealed } = await sample();
    const forged = await encrypt(plainFile(3 * PIECE + 500, 2), sealed.key);
    await rejected(decrypt(forged.encrypted, sealed));
    // And it is the check that caught it: with its own check, the forgery opens.
    expectSameBytes(await decrypt(forged.encrypted, { key: sealed.key, check: forged.check }), plainFile(3 * PIECE + 500, 2));
  });

  it('a wrong check value, before the last piece is passed on', async () => {
    const { sealed } = await sample();
    const given: Uint8Array[] = [];
    const check = newFileKey(); // 32 random bytes, like a check value
    await rejected(decryptFile(arriving(sealed.encrypted), { key: sealed.key, check }, (b) => void given.push(b)));
    // The full pieces were passed on, each having opened; never the last.
    expect(given.map((b) => b.length)).toEqual([PIECE, PIECE, PIECE]);
  });

  it('something that is not an encrypted file at all — and says so', async () => {
    const { sealed } = await sample();
    await rejected(decrypt(plainFile(5000), sealed));
    await expect(decrypt(plainFile(5000), sealed)).rejects.toThrow('not an encrypted file');
    // Nor one of a format to come: the header names the format.
    const later = sealed.encrypted.slice();
    later[3] = '2'.charCodeAt(0); // TCF2
    await expect(decrypt(later, sealed)).rejects.toThrow('not an encrypted file');
  });
});

describe('the format', () => {
  it('is a header, then pieces that secretbox opens with nonce prefix ‖ number ‖ last', async () => {
    const plain = plainFile(PIECE + 10);
    const sealed = await encrypt(plain);
    const e = sealed.encrypted;
    expect(new TextDecoder().decode(e.subarray(0, 4))).toBe('TCF1');
    const nonce = (n: number, last: number) => {
      const out = new Uint8Array(24);
      out.set(e.subarray(4, 20));
      out[22] = n; // small numbers: only the lowest byte of the 7
      out[23] = last;
      return out;
    };
    const key = Uint8Array.from(atob(sealed.key.replace(/-/g, '+').replace(/_/g, '/') + '='), (c) => c.charCodeAt(0));
    const first = nacl.secretbox.open(e.subarray(20, 20 + SEALED), nonce(0, 0), key);
    const second = nacl.secretbox.open(e.subarray(20 + SEALED), nonce(1, 1), key);
    expectSameBytes(first!, plain.subarray(0, PIECE));
    expectSameBytes(second!, plain.subarray(PIECE));
  });
});
