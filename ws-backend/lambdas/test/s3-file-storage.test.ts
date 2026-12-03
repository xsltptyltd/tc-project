// What is particular to the S3 FileStorage, read off its links: signing is a local
// computation, so none of this needs an S3. What any FileStorage does — links that work,
// and are refused when they must be — is file-storage-contract.test.ts, on a local S3.
import { describe, expect, it } from 'vitest';
import { S3FileStorage } from '../src/adapters/s3-file-storage';
import { newFileId } from '../src/core/files';

const T = 1_800_000_000; // 2027-01-15T08:00:00Z
const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'not-a-secret' };

/** A storage as a Lambda has it: the bucket, the region, AWS's S3 — only the keys are made up. */
const onAws = () => new S3FileStorage({ bucket: 'tc-dev-files', region: 'us-west-2', credentials, now: () => T });

describe('an S3 upload link', () => {
  it('is a presigned PUT of the object files/<id>, on AWS’s S3, in the bucket’s own host name', async () => {
    const fileId = newFileId();
    const link = new URL((await onAws().createUploadLink(fileId, { size: 2048, expiresInSeconds: 120 })).url);
    expect(link.origin).toBe('https://tc-dev-files.s3.us-west-2.amazonaws.com');
    expect(link.pathname).toBe(`/files/${fileId}`);
    expect(link.searchParams.get('x-id')).toBe('PutObject');
    expect(link.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
  });

  it('has its length signed: S3 takes exactly that many bytes, no other', async () => {
    const link = new URL((await onAws().createUploadLink(newFileId(), { size: 2048, expiresInSeconds: 120 })).url);
    expect(link.searchParams.get('X-Amz-SignedHeaders')!.split(';')).toContain('content-length');
  });

  it('carries no checksum of an empty body, which S3 would hold every real upload to', async () => {
    // The SDK's default since 2025 signs x-amz-checksum-crc32 of the (empty) request into
    // a presigned PUT; S3 then refuses any body that does not match it — every file.
    const link = new URL((await onAws().createUploadLink(newFileId(), { size: 2048, expiresInSeconds: 120 })).url);
    expect([...link.searchParams.keys()].filter((name) => /checksum/i.test(name))).toEqual([]);
  });

  it('is signed as of the storage’s clock, for the lifetime asked for', async () => {
    const { url, expiresAt } = await onAws().createUploadLink(newFileId(), { size: 1, expiresInSeconds: 120 });
    const link = new URL(url);
    expect(link.searchParams.get('X-Amz-Date')).toBe('20270115T080000Z');
    expect(link.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(expiresAt).toBe(T + 120);
  });
});

describe('an S3 download link', () => {
  it('is a presigned GET of the same object, with no length to it', async () => {
    const fileId = newFileId();
    const link = new URL((await onAws().createDownloadLink(fileId, { expiresInSeconds: 60 })).url);
    expect(link.pathname).toBe(`/files/${fileId}`);
    expect(link.searchParams.get('x-id')).toBe('GetObject');
    expect(link.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(link.searchParams.get('X-Amz-Expires')).toBe('60');
  });

  it('is different for every file, and names only that one', async () => {
    const storage = onAws();
    const [a, b] = [newFileId(), newFileId()];
    const [linkA, linkB] = [
      await storage.createDownloadLink(a, { expiresInSeconds: 60 }),
      await storage.createDownloadLink(b, { expiresInSeconds: 60 }),
    ];
    expect(linkA.url).toContain(a);
    expect(linkA.url).not.toContain(b);
    expect(new URL(linkA.url).searchParams.get('X-Amz-Signature')).not.toBe(new URL(linkB.url).searchParams.get('X-Amz-Signature'));
  });
});

describe('making links', () => {
  it('asks nothing of S3: it is a signature, computed here — these tests reach no network', async () => {
    // The endpoint below does not exist: if signing sent a request, this would fail.
    const storage = new S3FileStorage({
      bucket: 'tc-dev-files',
      region: 'us-west-2',
      credentials,
      endpoint: 'http://127.0.0.1:1',
      forcePathStyle: true,
      now: () => T,
    });
    const link = await storage.createUploadLink(newFileId(), { size: 1, expiresInSeconds: 1 });
    expect(link.url.startsWith('http://127.0.0.1:1/tc-dev-files/files/')).toBe(true);
  });
});
