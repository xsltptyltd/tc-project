import { resolve } from 'node:path';
import {
  FILE_LINK_TTL_MAX_SECONDS,
  FILE_LINK_TTL_SECONDS,
  INVITATION_TTL_MAX_SECONDS,
  INVITATION_TTL_SECONDS,
  MESSAGE_TTL_SECONDS,
} from 'tc-protocol';
import { DynamoStore } from '../src/adapters/dynamodb-store';
import { S3FileStorage } from '../src/adapters/s3-file-storage';
import { FakeDynamoDB } from '../test/fake-dynamodb';
import { ensureLocalBucket, LOCAL_S3_CREDENTIALS, LOCAL_S3_REGION } from './s3proxy';
import { startLocalServer } from './server';

// HOST=0.0.0.0 makes the server reachable from a phone on the same network.
// MESSAGE_TTL_SECONDS=1 makes unacknowledged messages expire after a second, to watch it.
// INVITATION_TTL_SECONDS=60 leaves a minute to accept an invitation (default 20 s).
// FILE_LINK_TTL_SECONDS=300 makes file links last five minutes (default 2 min). A file
// itself lasts as long as a message: MESSAGE_TTL_SECONDS.
// TC_STORE=dynamodb runs on the DynamoDB store the Lambdas use, talking to the in-memory
// stand-in for the DynamoDB client (test/fake-dynamodb.ts) — not to AWS.
// TC_FILES is where uploaded files are kept (default ./.tc-files), with the key that signs
// their links; `npm run file-links` makes links with the same key (D22).
// TC_FILES_URL=http://192.168.1.20:8787 is where the links to those files point, when the
// devices do not reach this server at 127.0.0.1: a phone on the same network (with
// HOST=0.0.0.0), or an Android emulator without port forwarding (http://10.0.2.2:8787).
// TC_S3_ENDPOINT=http://127.0.0.1:9000 keeps them on a local S3 instead — `npm run dev:s3`
// — in the bucket TC_S3_BUCKET (default tc-local-files), through the S3 FileStorage the
// Lambdas use (D25).
function seconds(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    console.error(`${name} must be a whole number from 1 to ${max}`);
    process.exit(1);
  }
  return value;
}

const ttl = seconds('MESSAGE_TTL_SECONDS', MESSAGE_TTL_SECONDS, MESSAGE_TTL_SECONDS);
const invitationTtl = seconds('INVITATION_TTL_SECONDS', INVITATION_TTL_SECONDS, INVITATION_TTL_MAX_SECONDS);
const fileLinkTtl = seconds('FILE_LINK_TTL_SECONDS', FILE_LINK_TTL_SECONDS, FILE_LINK_TTL_MAX_SECONDS);

const storeName = process.env.TC_STORE ?? 'memory';
if (storeName !== 'memory' && storeName !== 'dynamodb') {
  console.error('TC_STORE must be memory (the default) or dynamodb');
  process.exit(1);
}

const filesRoot = resolve(process.env.TC_FILES ?? './.tc-files');
const filesUrl = process.env.TC_FILES_URL;
if (filesUrl !== undefined && !/^https?:\/\/[^/?#]+$/.test(filesUrl)) {
  console.error('TC_FILES_URL must be an address like http://192.168.1.20:8787, with nothing after the port');
  process.exit(1);
}
const s3Endpoint = process.env.TC_S3_ENDPOINT;
const s3Bucket = process.env.TC_S3_BUCKET ?? 'tc-local-files';

async function s3Files(endpoint: string): Promise<S3FileStorage> {
  try {
    await ensureLocalBucket(endpoint, s3Bucket);
  } catch {
    console.error(`no S3 at ${endpoint} — start one with: npm run dev:s3`);
    process.exit(1);
  }
  return new S3FileStorage({
    bucket: s3Bucket,
    endpoint,
    region: LOCAL_S3_REGION,
    credentials: LOCAL_S3_CREDENTIALS,
    forcePathStyle: true,
  });
}

// Not top-level await: the scripts run as CommonJS.
const files = s3Endpoint ? s3Files(s3Endpoint) : Promise.resolve(undefined);

files
  .then((s3) =>
    startLocalServer(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1', {
      messageTtlSeconds: ttl,
      invitationTtlSeconds: invitationTtl,
      fileLinkTtlSeconds: fileLinkTtl,
      ...(s3 ? { files: s3 } : { filesRoot, ...(filesUrl !== undefined && { filesUrl }) }),
      ...(storeName === 'dynamodb' && { store: new DynamoStore('tc-local', new FakeDynamoDB(100)) }),
    }),
  )
  .then((server) => {
    console.log(
      `tap-chat local server listening on ${server.url}, messages kept ${ttl} s at most, ` +
        `invitations valid ${invitationTtl} s, ` +
        (storeName === 'dynamodb' ? 'store: DynamoDB (stand-in client, not AWS)' : 'store: memory') +
        `, file links valid ${fileLinkTtl} s, ` +
        (s3Endpoint ? `files on S3 at ${s3Endpoint}, bucket ${s3Bucket}` : `files kept in ${filesRoot} (${filesUrl ?? 'http://…'}/files/)`),
    );
  });
