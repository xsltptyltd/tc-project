// A local S3, for development and tests (design/DECISIONS.md D25): S3Proxy, a Java server
// speaking the S3 API, here keeping everything in memory. Chosen because it checks what
// S3 checks for a presigned URL — signature, method, expiry and signed length — where
// the other local S3s tried (s3rver, moto) accept a link with a wrong signature.
//
//   npm run s3:download     fetch the S3Proxy jar once, into .tc-s3proxy/ (Java 17+ runs it)
//   npm run dev:s3          a local S3 on http://127.0.0.1:9000, for TC_S3_ENDPOINT
//
// The jar comes from Maven Central and is checked against the hash below before it is
// ever run.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, HeadBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

export const S3PROXY_VERSION = '4.1.0';
const JAR_URL = `https://repo1.maven.org/maven2/org/gaul/s3proxy/${S3PROXY_VERSION}/s3proxy-${S3PROXY_VERSION}-jar-with-dependencies.jar`;
/** Of the jar above; its SHA-1 matches the one Maven Central publishes beside it. */
const JAR_SHA256 = 'a4d025969aaf796616ed4b1e2491d87d455ce84bb28cb9db086b2e6aaa68b48d';

/** Where the jar is kept: at the repository's root, git-ignored. */
export const S3PROXY_JAR = join(
  fileURLToPath(new URL('../../../.tc-s3proxy/', import.meta.url)),
  `s3proxy-${S3PROXY_VERSION}.jar`,
);

/** The local S3's account. Not a secret: it exists only on this machine, in memory. */
export const LOCAL_S3_CREDENTIALS = { accessKeyId: 'local-identity', secretAccessKey: 'local-credential' };
export const LOCAL_S3_REGION = 'us-east-1';
export const LOCAL_S3_PORT = 9000;

/** Whether a local S3 can be started here: the jar downloaded, and Java to run it. */
export function s3proxyAvailable(): boolean {
  return existsSync(S3PROXY_JAR) && spawnSync('java', ['-version'], { stdio: 'ignore' }).status === 0;
}

/** Fetches the jar, checks its hash, and keeps it only if it matches. */
export async function downloadS3Proxy(): Promise<void> {
  if (existsSync(S3PROXY_JAR)) return;
  mkdirSync(join(S3PROXY_JAR, '..'), { recursive: true });
  const response = await fetch(JAR_URL);
  if (!response.ok || !response.body) throw new Error(`could not download S3Proxy: ${response.status} from ${JAR_URL}`);
  const partial = `${S3PROXY_JAR}.part`;
  const hash = createHash('sha256');
  const body = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  body.on('data', (chunk: Buffer) => hash.update(chunk));
  await pipeline(body, createWriteStream(partial));
  const actual = hash.digest('hex');
  if (actual !== JAR_SHA256) {
    rmSync(partial, { force: true });
    throw new Error(`S3Proxy jar refused: its SHA-256 is ${actual}, expected ${JAR_SHA256}`);
  }
  renameSync(partial, S3PROXY_JAR);
}

export interface LocalS3 {
  endpoint: string;
  stop(): Promise<void>;
}

/**
 * Starts a local S3 on `port` (a free one by default), requiring AWS signatures made with
 * LOCAL_S3_CREDENTIALS. Everything is in memory and goes when it stops.
 */
export async function startS3Proxy({ port = 0, quiet = true } = {}): Promise<LocalS3> {
  if (!s3proxyAvailable()) throw new Error('no local S3: run npm run s3:download (and install Java 17+)');
  const actualPort = port || (await freePort());
  const endpoint = `http://127.0.0.1:${actualPort}`;
  const dir = mkdtempSync(join(tmpdir(), 'tc-s3proxy-'));
  const properties = join(dir, 's3proxy.conf');
  writeFileSync(
    properties,
    [
      `s3proxy.endpoint=${endpoint}`,
      // The part that matters: every request must be signed, as on S3.
      's3proxy.authorization=aws-v2-or-v4',
      `s3proxy.identity=${LOCAL_S3_CREDENTIALS.accessKeyId}`,
      `s3proxy.credential=${LOCAL_S3_CREDENTIALS.secretAccessKey}`,
      'jclouds.provider=transient',
      'jclouds.identity=unused',
      'jclouds.credential=unused',
    ].join('\n'),
  );
  const java: ChildProcess = spawn('java', ['-jar', S3PROXY_JAR, '--properties', properties], {
    stdio: quiet ? 'ignore' : 'inherit',
  });
  const exited = new Promise<void>((resolve) => java.once('exit', () => resolve()));
  try {
    await listening(actualPort, exited);
  } catch (error) {
    java.kill();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    endpoint,
    async stop() {
      java.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const localClient = (endpoint: string) =>
  new S3Client({ endpoint, region: LOCAL_S3_REGION, credentials: LOCAL_S3_CREDENTIALS, forcePathStyle: true });

/** Creates `bucket` on the local S3 if it is not there. On AWS, buckets come from infra/s3. */
export async function ensureLocalBucket(endpoint: string, bucket: string): Promise<void> {
  const client = localClient(endpoint);
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } finally {
    client.destroy();
  }
}

/** The keys of what is in `bucket` on the local S3 (the first thousand): for tests. */
export async function localObjects(endpoint: string, bucket: string): Promise<string[]> {
  const client = localClient(endpoint);
  try {
    const { Contents } = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
    return (Contents ?? []).map((object) => object.Key!);
  } finally {
    client.destroy();
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Resolves once something accepts connections on `port`; rejects if Java exits first. */
async function listening(port: number, exited: Promise<void>): Promise<void> {
  let gone = false;
  void exited.then(() => (gone = true));
  for (let waited = 0; waited < 60_000; waited += 100) {
    if (gone) throw new Error('S3Proxy exited before it was ready');
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.end();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('S3Proxy did not start within a minute');
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'download') {
    await downloadS3Proxy();
    console.log(`S3Proxy ${S3PROXY_VERSION} is in ${S3PROXY_JAR}`);
    return;
  }
  if (command === 'start') {
    const port = Number(process.env.PORT ?? LOCAL_S3_PORT);
    const s3 = await startS3Proxy({ port, quiet: true });
    console.log(`local S3 (S3Proxy ${S3PROXY_VERSION}, in memory) on ${s3.endpoint} — start the server with:`);
    console.log(`  TC_S3_ENDPOINT=${s3.endpoint} npm run dev:server`);
    const stop = () => void s3.stop().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  console.error('usage: tsx local/s3proxy.ts download | start');
  process.exit(1);
}

if (process.argv[1]?.endsWith('s3proxy.ts')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
