// The file exchange with the files on S3 — a local S3Proxy, which checks links as S3 does
// — through the S3 FileStorage the Lambdas use (D25). Run with `npm run test:s3`, not
// `npm test`: it starts a Java process, from the jar `npm run s3:download` fetches.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { S3FileStorage } from '../../ws-backend/lambdas/src/adapters/s3-file-storage';
import {
  ensureLocalBucket,
  LOCAL_S3_CREDENTIALS,
  LOCAL_S3_REGION,
  localObjects,
  startS3Proxy,
  type LocalS3,
} from '../../ws-backend/lambdas/local/s3proxy';
import { Profiles } from '../src/profile';
import { simulateFileExchange, type FileExchangeResult } from '../src/simulate-file-exchange';

describe('npm run simulate-file-exchange, with the files on S3 (a local S3Proxy)', () => {
  let s3: LocalS3;
  let server: LocalServer;
  let dir: string;
  let result: FileExchangeResult;
  const bucket = 'tc-simulation-files';

  beforeAll(async () => {
    await init();
    s3 = await startS3Proxy();
    await ensureLocalBucket(s3.endpoint, bucket);
    const files = new S3FileStorage({
      bucket,
      endpoint: s3.endpoint,
      region: LOCAL_S3_REGION,
      credentials: LOCAL_S3_CREDENTIALS,
      forcePathStyle: true,
    });
    server = await startLocalServer(0, '127.0.0.1', { files });
    dir = mkdtempSync(join(tmpdir(), 'tc-simulation-'));
    result = await simulateFileExchange({ url: server.url, profiles: new Profiles(dir), seed: 7 });
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await s3?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers every file intact — those that waited for someone offline too', () => {
    expect(result.intact).toBe(result.deliveries);
    expect(result.waited).toBeGreaterThan(0);
  });

  it('refuses all it must, S3 doing the refusing of links', () => {
    expect(result.refused).toHaveLength(9);
  });

  it('leaves the bucket empty: each file deleted once its last receiver had it', async () => {
    expect(await localObjects(s3.endpoint, bucket)).toEqual([]);
  });
});
