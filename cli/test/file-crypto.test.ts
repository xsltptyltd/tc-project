// `cli encrypt-file` and `cli decrypt-file`, on real files in a temporary directory: what
// is decrypted is the file, and nothing appears unless it is — nor over anything.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptedFileSize, FILE_PIECE_BYTES, FileRejected, init, newFileKey } from 'tc-crypto';
import {
  decryptedPathFor,
  decryptFileAt,
  encryptedPathFor,
  encryptFileAt,
  FileCommandError,
  fileNote,
  joinValues,
  parseFileNote,
} from '../src/file-crypto';

let dir: string;
const at = (name: string) => join(dir, name);
/** Every name in the directory, hidden ones included: nothing may be left behind. */
const names = () => readdirSync(dir).sort();

beforeAll(() => init());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tc-file-crypto-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A file of `length` bytes, not all alike. */
function photo(length: number): Buffer {
  return Buffer.from(Array.from({ length }, (_, i) => (i * 97 + (i >> 10)) % 256));
}

describe('encrypting a file on disk, then decrypting it', () => {
  it('gives back the file, byte for byte, across several pieces', async () => {
    writeFileSync(at('photo.png'), photo(3 * FILE_PIECE_BYTES + 1234));
    const sealed = await encryptFileAt(at('photo.png'), at('sent.enc'));
    expect(statSync(at('sent.enc')).size).toBe(sealed.encryptedSize);
    expect(sealed.encryptedSize).toBe(encryptedFileSize(sealed.size));
    const { size } = await decryptFileAt(at('sent.enc'), at('received.png'), sealed);
    expect(size).toBe(3 * FILE_PIECE_BYTES + 1234);
    expect(readFileSync(at('received.png')).equals(readFileSync(at('photo.png')))).toBe(true);
    expect(names()).toEqual(['photo.png', 'received.png', 'sent.enc']);
  });

  it('works for an empty file', async () => {
    writeFileSync(at('empty'), '');
    const sealed = await encryptFileAt(at('empty'), at('empty.enc'));
    await decryptFileAt(at('empty.enc'), at('back'), sealed);
    expect(readFileSync(at('back'))).toHaveLength(0);
  });

  it('uses a new key each time, so the same file never encrypts the same', async () => {
    writeFileSync(at('a'), photo(1000));
    const [one, two] = [await encryptFileAt(at('a'), at('1.enc')), await encryptFileAt(at('a'), at('2.enc'))];
    expect(one.key).not.toBe(two.key);
    expect(readFileSync(at('1.enc')).equals(readFileSync(at('2.enc')))).toBe(false);
  });

  it('writes the encrypted file only readable by its owner', async () => {
    writeFileSync(at('a'), photo(10));
    await encryptFileAt(at('a'), at('a.enc'));
    expect(statSync(at('a.enc')).mode & 0o777).toBe(0o600);
  });
});

describe('decrypting refuses, and writes nothing at all', () => {
  async function sent() {
    writeFileSync(at('photo.png'), photo(2 * FILE_PIECE_BYTES + 99));
    return encryptFileAt(at('photo.png'), at('sent.enc'));
  }
  const before = ['photo.png', 'sent.enc'];

  it('a file with one byte changed', async () => {
    const secrets = await sent();
    const bytes = readFileSync(at('sent.enc'));
    bytes[FILE_PIECE_BYTES + 500]! ^= 0xff;
    writeFileSync(at('sent.enc'), bytes);
    await expect(decryptFileAt(at('sent.enc'), at('out'), secrets)).rejects.toBeInstanceOf(FileRejected);
    expect(names()).toEqual(before);
  });

  it('a file cut short, or with bytes added', async () => {
    const secrets = await sent();
    const bytes = readFileSync(at('sent.enc'));
    for (const changed of [bytes.subarray(0, bytes.length - 1), Buffer.concat([bytes, Buffer.from([0])])]) {
      writeFileSync(at('sent.enc'), changed);
      await expect(decryptFileAt(at('sent.enc'), at('out'), secrets)).rejects.toBeInstanceOf(FileRejected);
      expect(names()).toEqual(before);
    }
  });

  it('the wrong key, or the wrong check value', async () => {
    const secrets = await sent();
    for (const wrong of [{ ...secrets, key: newFileKey() }, { ...secrets, check: newFileKey() }]) {
      await expect(decryptFileAt(at('sent.enc'), at('out'), wrong)).rejects.toBeInstanceOf(FileRejected);
      expect(names()).toEqual(before);
    }
  });

  it('a file that was never encrypted', async () => {
    const secrets = await sent();
    await expect(decryptFileAt(at('photo.png'), at('out'), secrets)).rejects.toThrow('not an encrypted file');
    expect(names()).toEqual(before);
  });
});

describe('never overwriting', () => {
  it('refuses to decrypt over an existing file — the sender’s own original, say', async () => {
    writeFileSync(at('photo.png'), photo(100));
    const secrets = await encryptFileAt(at('photo.png'), at('photo.png.enc'));
    await expect(decryptFileAt(at('photo.png.enc'), at('photo.png'), secrets)).rejects.toThrow('already exists');
    expect(readFileSync(at('photo.png')).equals(photo(100))).toBe(true);
    expect(names()).toEqual(['photo.png', 'photo.png.enc']);
  });

  it('refuses to encrypt over an existing file, before reading anything', async () => {
    writeFileSync(at('photo.png'), photo(100));
    writeFileSync(at('photo.png.enc'), 'keep me');
    await expect(encryptFileAt(at('photo.png'), at('photo.png.enc'))).rejects.toBeInstanceOf(FileCommandError);
    expect(readFileSync(at('photo.png.enc'), 'utf8')).toBe('keep me');
  });

  it('says plainly when the input is missing, or not a file', async () => {
    await expect(encryptFileAt(at('nope'), at('nope.enc'))).rejects.toThrow('no such file');
    await expect(encryptFileAt(dir, at('d.enc'))).rejects.toThrow('is not a file');
    expect(names()).toEqual([]);
  });
});

describe('names and arguments', () => {
  it('names the encrypted file <file>.enc, and the decrypted one without it', () => {
    expect(encryptedPathFor('photo.png')).toBe('photo.png.enc');
    expect(decryptedPathFor('photo.png.enc')).toBe('photo.png');
    expect(decryptedPathFor('dir/photo.png.enc')).toBe('dir/photo.png');
    expect(decryptedPathFor('download')).toBe('download.dec');
    expect(decryptedPathFor('.enc')).toBe('.enc.dec');
  });

  it('takes the word after --key or --check as its value, even one starting with "-"', () => {
    const key = '-BEDSJKSnsWqw1X06PXLtxIRuBDv5-p5Q6hcxcyntBg';
    expect(joinValues(['--key', key, '--check', '--x', 'f.enc'], ['--key', '--check'])).toEqual([
      `--key=${key}`,
      '--check=--x',
      'f.enc',
    ]);
    expect(joinValues(['f.enc', '--key'], ['--key'])).toEqual(['f.enc', '--key']); // nothing after it
  });

  it('writes and reads back the note a sender puts in its message: id, key, check, size, name', () => {
    const note = { fileId: 'F'.repeat(43), key: newFileKey(), check: newFileKey(), size: 1234, name: 'holiday photo.jpg' };
    const text = fileNote(note);
    expect(text).toBe(`file ${note.fileId} key ${note.key} check ${note.check} size 1234 name holiday photo.jpg`);
    expect(parseFileNote(text)).toEqual(note);
    const bare = { fileId: note.fileId, key: note.key, check: note.check };
    expect(parseFileNote(fileNote(bare))).toEqual(bare);
  });

  it('reads no note in an ordinary message, or in a damaged one', () => {
    const key = newFileKey();
    for (const text of ['see you at 8', `file ${'F'.repeat(43)} key ${key}`, `file short key ${key} check ${key}`]) {
      expect(parseFileNote(text), text).toBeUndefined();
    }
  });
});
