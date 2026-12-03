// What every FileStorage must do (D22, D25): the tests, registered by each implementation's
// own file — file-storage-contract.test.ts for the local storage, and
// file-storage-contract.s3.test.ts for S3, on a local S3 that checks signatures as S3 does
// (`npm run test:s3`). Only the interface and plain HTTP are used: a link is made, then
// used the way a device (or curl) would use it.
//
// Time is real: S3 checks a link's expiry against its own clock. A link made "a minute
// ago" is one signed with the clock set back a minute. Expiry to the second is tested on
// the local storage alone (local-file-storage.test.ts), whose clock a test can hold.
import { afterEach, describe, expect, it } from 'vitest';
import { FILE_MAX_BYTES, newFileId, STORAGE_LINK_TTL_MAX_SECONDS } from '../src/core/files';
import type { FileStorage } from '../src/core/ports';

export interface FileStorageUnderTest {
  files: FileStorage;
  /** When links are made, in epoch seconds: the real time, set back to sign in the past. */
  clock: { now: number };
  /** The query parameter that carries a link's signature. */
  signatureParam: string;
  close(): Promise<void>;
}

export const realNow = () => Math.floor(Date.now() / 1000);

/** Bytes that fetch can send as they are. */
type Bytes = Uint8Array<ArrayBuffer>;

const put = (url: string, body: Bytes) => fetch(url, { method: 'PUT', body });
/** What a download link gives: the status, and the bytes if there were any. */
async function download(url: string): Promise<{ status: number; bytes?: Uint8Array }> {
  const res = await fetch(url);
  return res.ok ? { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) } : { status: res.status };
}
const refused = (status: number) => status >= 400 && status < 500;

/** Stands for an encrypted file: bytes of every value, in no particular order. */
function ciphertext(length: number): Bytes {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 151 + 7) % 256;
  return bytes;
}

/** The link with the last character of one query parameter's value changed. */
function withChanged(url: string, name: string): string {
  const changed = new URL(url);
  const value = changed.searchParams.get(name)!;
  changed.searchParams.set(name, value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A'));
  return changed.toString();
}

/**
 * Registers the contract's tests for one implementation: `open` makes a fresh storage for
 * each test.
 */
export function fileStorageContract(name: string, open: () => Promise<FileStorageUnderTest>): void {
  describe(`file storage ${name}`, () => {
    let under: FileStorageUnderTest;
    const start = async () => (under = await open());
    afterEach(async () => {
      await under?.close();
    });

    /** Uploads `bytes` to a new file through a fresh link; resolves its id. */
    async function stored(bytes: Bytes): Promise<string> {
      const fileId = newFileId();
      const upload = await under.files.createUploadLink(fileId, { size: bytes.length, expiresInSeconds: 60 });
      expect((await put(upload.url, bytes)).status).toBe(200);
      return fileId;
    }
    const downloadLink = async (fileId: string, expiresInSeconds = 60) =>
      (await under.files.createDownloadLink(fileId, { expiresInSeconds })).url;
    /** Makes a link `secondsAgo` seconds ago: signed with the clock set back. */
    async function madeAgo<T>(secondsAgo: number, make: () => Promise<T>): Promise<T> {
      const now = under.clock.now;
      under.clock.now = now - secondsAgo;
      try {
        return await make();
      } finally {
        under.clock.now = now;
      }
    }

    describe('a file', () => {
      it('comes back from its download link exactly as it was uploaded', async () => {
        const { files } = await start();
        const fileId = newFileId();
        const bytes = ciphertext(100_000);
        const upload = await files.createUploadLink(fileId, { size: 100_000, expiresInSeconds: 60 });
        expect((await put(upload.url, bytes)).status).toBe(200);
        expect(await download(await downloadLink(fileId))).toEqual({ status: 200, bytes });
      });

      it('can be downloaded with a link made before it was uploaded', async () => {
        const { files } = await start();
        const fileId = newFileId();
        const early = await downloadLink(fileId);
        expect((await download(early)).status).toBe(404);
        const upload = await files.createUploadLink(fileId, { size: 10, expiresInSeconds: 60 });
        await put(upload.url, ciphertext(10));
        expect(await download(early)).toEqual({ status: 200, bytes: ciphertext(10) });
      });

      it('can be downloaded more than once, and by more than one link', async () => {
        await start();
        const fileId = await stored(ciphertext(50));
        const [one, two] = [await downloadLink(fileId), await downloadLink(fileId, 120)];
        expect((await download(one)).bytes).toEqual(ciphertext(50));
        expect((await download(one)).bytes).toEqual(ciphertext(50));
        expect((await download(two)).bytes).toEqual(ciphertext(50));
      });

      it('is replaced by a second upload to the same id', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(20));
        const again = await files.createUploadLink(fileId, { size: 3, expiresInSeconds: 60 });
        await put(again.url, new Uint8Array([1, 2, 3]));
        expect((await download(await downloadLink(fileId))).bytes).toEqual(new Uint8Array([1, 2, 3]));
      });

      it('is kept apart from every other file', async () => {
        await start();
        const a = await stored(ciphertext(10));
        const b = await stored(new Uint8Array([9, 9]));
        expect((await download(await downloadLink(a))).bytes).toEqual(ciphertext(10));
        expect((await download(await downloadLink(b))).bytes).toEqual(new Uint8Array([9, 9]));
      });

      it('that was never uploaded is not found', async () => {
        await start();
        expect(await download(await downloadLink(newFileId()))).toEqual({ status: 404 });
      });
    });

    describe('the size of an upload link', () => {
      it('lets through a file of exactly that size', async () => {
        const { files } = await start();
        const fileId = newFileId();
        const upload = await files.createUploadLink(fileId, { size: 2048, expiresInSeconds: 60 });
        expect((await put(upload.url, ciphertext(2048))).status).toBe(200);
        expect((await download(await downloadLink(fileId))).bytes).toHaveLength(2048);
      });

      it('refuses one byte more, or one byte less, and stores nothing', async () => {
        const { files } = await start();
        for (const length of [2049, 2047]) {
          const fileId = newFileId();
          const upload = await files.createUploadLink(fileId, { size: 2048, expiresInSeconds: 60 });
          expect(refused((await put(upload.url, ciphertext(length))).status), `${length} bytes`).toBe(true);
          expect((await download(await downloadLink(fileId))).status).toBe(404);
        }
      });

      it('refuses another size without touching the file already stored', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(10));
        const upload = await files.createUploadLink(fileId, { size: 10, expiresInSeconds: 60 });
        expect(refused((await put(upload.url, ciphertext(11))).status)).toBe(true);
        expect((await download(await downloadLink(fileId))).bytes).toEqual(ciphertext(10));
      });
    });

    describe('expiry', () => {
      it('is when the link says: now plus the lifetime asked for', async () => {
        const { files, clock } = await start();
        const fileId = newFileId();
        expect((await files.createUploadLink(fileId, { size: 1, expiresInSeconds: 90 })).expiresAt).toBe(clock.now + 90);
        expect((await files.createDownloadLink(fileId, { expiresInSeconds: 30 })).expiresAt).toBe(clock.now + 30);
      });

      it('leaves an upload link usable within its lifetime, and refuses it after', async () => {
        const { files } = await start();
        const [fresh, stale] = [newFileId(), newFileId()];
        const recent = await madeAgo(40, () => files.createUploadLink(fresh, { size: 10, expiresInSeconds: 60 }));
        const old = await madeAgo(70, () => files.createUploadLink(stale, { size: 10, expiresInSeconds: 60 }));
        expect((await put(recent.url, ciphertext(10))).status).toBe(200);
        expect((await put(old.url, ciphertext(10))).status).toBe(403);
        expect((await download(await downloadLink(stale))).status).toBe(404);
      });

      it('leaves a download link usable within its lifetime, and refuses it after', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(10));
        const recent = await madeAgo(40, () => files.createDownloadLink(fileId, { expiresInSeconds: 60 }));
        const old = await madeAgo(70, () => files.createDownloadLink(fileId, { expiresInSeconds: 60 }));
        expect((await download(recent.url)).status).toBe(200);
        expect(await download(old.url)).toEqual({ status: 403 });
      });
    });

    describe('a link', () => {
      it('with any part of its query changed is refused: an upload link stores nothing', async () => {
        const { files } = await start();
        const fileId = newFileId();
        const upload = await files.createUploadLink(fileId, { size: 10, expiresInSeconds: 60 });
        const names = [...new URL(upload.url).searchParams.keys()];
        expect(names).toContain(under.signatureParam);
        for (const name of names) {
          expect(refused((await put(withChanged(upload.url, name), ciphertext(10))).status), name).toBe(true);
        }
        expect((await download(await downloadLink(fileId))).status).toBe(404);
      });

      it('with any part of its query changed is refused: a download link gives nothing', async () => {
        await start();
        const link = await downloadLink(await stored(ciphertext(10)));
        for (const name of new URL(link).searchParams.keys()) {
          expect(refused((await download(withChanged(link, name))).status), name).toBe(true);
        }
      });

      it('with any part of its query left out is refused', async () => {
        await start();
        const link = await downloadLink(await stored(ciphertext(10)));
        for (const name of new URL(link).searchParams.keys()) {
          const without = new URL(link);
          without.searchParams.delete(name);
          expect(refused((await download(without.toString())).status), name).toBe(true);
        }
      });

      it('for one file does not open another', async () => {
        await start();
        const mine = await stored(ciphertext(10));
        const theirs = await stored(ciphertext(20));
        const link = new URL(await downloadLink(mine));
        link.pathname = link.pathname.replace(mine, theirs);
        expect((await download(link.toString())).status).toBe(403);
      });

      it('to download cannot upload, and one to upload cannot download', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(10));
        expect((await put(await downloadLink(fileId), ciphertext(10))).status).toBe(403);
        const upload = await files.createUploadLink(fileId, { size: 10, expiresInSeconds: 60 });
        expect((await download(upload.url)).status).toBe(403);
        expect((await download(await downloadLink(fileId))).bytes).toEqual(ciphertext(10));
      });

      it('that is not valid says nothing about whether the file exists', async () => {
        await start();
        const there = await downloadLink(await stored(ciphertext(10)));
        const notThere = await downloadLink(newFileId());
        expect((await download(withChanged(there, under.signatureParam))).status).toBe(403);
        expect((await download(withChanged(notThere, under.signatureParam))).status).toBe(403);
      });
    });

    describe('deleting', () => {
      it('makes the file unavailable to every download link, old or new', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(10));
        const before = await downloadLink(fileId);
        await files.deleteFile(fileId);
        expect((await download(before)).status).toBe(404);
        expect((await download(await downloadLink(fileId))).status).toBe(404);
      });

      it('leaves every other file alone', async () => {
        const { files } = await start();
        const gone = await stored(ciphertext(10));
        const kept = await stored(ciphertext(20));
        await files.deleteFile(gone);
        expect((await download(await downloadLink(kept))).bytes).toEqual(ciphertext(20));
      });

      it('a file that is not there does nothing, and can be repeated', async () => {
        const { files } = await start();
        const fileId = await stored(ciphertext(10));
        await expect(files.deleteFile(newFileId())).resolves.toBeUndefined();
        await files.deleteFile(fileId);
        await expect(files.deleteFile(fileId)).resolves.toBeUndefined();
      });
    });

    describe('arguments', () => {
      it('refuses anything that is not a file id, before making a link or deleting', async () => {
        const { files } = await start();
        for (const bad of ['', 'short', '../../etc/passwd', '.signing-key', `${newFileId()}x`, 'a/'.repeat(22)]) {
          await expect(files.createUploadLink(bad, { size: 1, expiresInSeconds: 1 })).rejects.toThrow(RangeError);
          await expect(files.createDownloadLink(bad, { expiresInSeconds: 1 })).rejects.toThrow(RangeError);
          await expect(files.deleteFile(bad)).rejects.toThrow(RangeError);
        }
      });

      it('refuses a lifetime under a second, over 24 hours, or not whole', async () => {
        const { files } = await start();
        const fileId = newFileId();
        for (const bad of [0, -1, 1.5, STORAGE_LINK_TTL_MAX_SECONDS + 1, Number.NaN]) {
          await expect(files.createUploadLink(fileId, { size: 1, expiresInSeconds: bad })).rejects.toThrow(RangeError);
          await expect(files.createDownloadLink(fileId, { expiresInSeconds: bad })).rejects.toThrow(RangeError);
        }
        await expect(files.createDownloadLink(fileId, { expiresInSeconds: STORAGE_LINK_TTL_MAX_SECONDS })).resolves.toBeDefined();
      });

      it('refuses a size under a byte, over 5 GiB, or not whole', async () => {
        const { files } = await start();
        const fileId = newFileId();
        for (const bad of [0, -1, 2.5, FILE_MAX_BYTES + 1, Number.NaN]) {
          await expect(files.createUploadLink(fileId, { size: bad, expiresInSeconds: 1 })).rejects.toThrow(RangeError);
        }
        await expect(files.createUploadLink(fileId, { size: FILE_MAX_BYTES, expiresInSeconds: 1 })).resolves.toBeDefined();
      });
    });
  });
}
