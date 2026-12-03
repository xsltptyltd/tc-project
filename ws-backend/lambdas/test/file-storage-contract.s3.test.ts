// The file storage contract (file-storage-contract.ts), on S3: the S3 FileStorage the
// Lambdas use, against a local S3 — S3Proxy, which checks signatures, expiry, method and
// length as S3 does (D25). Started here, from the jar `npm run s3:download` fetches; it
// needs Java 17+. Run with `npm run test:s3`, not `npm test`: it starts a Java process.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll } from 'vitest';
import { S3FileStorage } from '../src/adapters/s3-file-storage';
import {
  ensureLocalBucket,
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  startS3Proxy,
  type LocalS3,
} from '../local/s3proxy';
import { fileStorageContract, realNow, type FileStorageUnderTest } from './file-storage-contract';

// One local S3 for the whole file; a bucket of its own for each test.
let s3: LocalS3;
beforeAll(async () => {
  s3 = await startS3Proxy(); // says what is missing, if it cannot start
});
afterAll(async () => {
  await s3?.stop();
});

async function s3Storage(): Promise<FileStorageUnderTest> {
  const bucket = `tc-test-${randomBytes(6).toString('hex')}`;
  await ensureLocalBucket(s3.endpoint, bucket);
  const clock = { now: realNow() };
  const files = new S3FileStorage({
    bucket,
    endpoint: s3.endpoint,
    region: LOCAL_S3_REGION,
    credentials: LOCAL_S3_CREDENTIALS,
    forcePathStyle: true,
    now: () => clock.now,
  });
  return { files, clock, signatureParam: 'X-Amz-Signature', close: async () => {} };
}

fileStorageContract('on S3 (a local S3Proxy)', s3Storage);
