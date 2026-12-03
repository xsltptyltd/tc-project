// Makes a new file id and its two links straight from the storage, with no devices and no
// contacts — to try the storage alone by hand with curl. Between two devices, it is the
// CLI that asks: npm run cli -- upload-link / download-link (D22).
//
//   npm run dev:server                              # terminal 1: answers the links
//   npm run file-links -- --size $(wc -c < ./test.png)   # terminal 2
//   curl -T ./test.png '<upload link>'
//   curl -o ./output '<download link>'
//
// It makes the links itself, with the signing key in TC_FILES, the way a Lambda presigns
// S3 links without asking S3: links are signed, not stored, so nothing needs to reach the
// server until curl does. Start both with the same TC_FILES (default ./.tc-files).
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { FILE_LINK_TTL_SECONDS } from 'tc-protocol';
import { STORAGE_LINK_TTL_MAX_SECONDS, FILE_MAX_BYTES, isFileId, newFileId } from '../src/core/files';
import type { FileStorage } from '../src/core/ports';
import { LocalFileStorage } from '../src/adapters/local-file-storage';

const DEFAULT_EXPIRES_IN_SECONDS = FILE_LINK_TTL_SECONDS;

export const USAGE = `usage:
  npm run file-links -- --size <n> [--expires-in <seconds>]
      a new file id, a link to upload it (PUT) and a link to download it (GET)
      --size        the size of the upload the link takes: exactly that many bytes,
                    as an S3 link would — for a file: --size $(wc -c < ./test.png)
      --expires-in  how long both links last, 1 to ${STORAGE_LINK_TTL_MAX_SECONDS} s (default ${DEFAULT_EXPIRES_IN_SECONDS})
  npm run file-links -- --delete <file id>
      delete a file; its download links answer 404 from then on

environment:
  TC_FILES  the directory the server keeps files and its signing key in (default ./.tc-files);
            must be the server's, or it refuses the links
  TC_URL    the server (default ws://127.0.0.1:8787); links are http on the same host and port`;

export type FileLinksCommand =
  | { command: 'links'; size: number; expiresInSeconds: number }
  | { command: 'delete'; fileId: string }
  | { command: 'help' };

/** Reads the command line; throws an Error saying what is wrong with it. */
export function parseFileLinksArgs(args: string[]): FileLinksCommand {
  const { values, positionals } = parseArgs({
    args,
    options: {
      size: { type: 'string' },
      'expires-in': { type: 'string' },
      delete: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`);
  if (values.help) return { command: 'help' };
  if (values.delete !== undefined) {
    if (values.size !== undefined || values['expires-in'] !== undefined) {
      throw new Error('--delete takes nothing else');
    }
    if (!isFileId(values.delete)) throw new Error('not a file id: 43 characters, letters, digits, - and _');
    return { command: 'delete', fileId: values.delete };
  }
  return {
    command: 'links',
    size: wholeNumber('--size', required('--size', values.size), 0, FILE_MAX_BYTES),
    expiresInSeconds: wholeNumber('--expires-in', values['expires-in'], DEFAULT_EXPIRES_IN_SECONDS, STORAGE_LINK_TTL_MAX_SECONDS),
  };
}

function required(flag: string, value: string | undefined): string {
  if (value === undefined) throw new Error(`${flag} is needed`);
  return value;
}

function wholeNumber(flag: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > max) throw new Error(`${flag} must be a whole number from 1 to ${max}`);
  return value;
}

/** Where the links point: the websocket server's host and port, over http. */
export function filesBaseUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  const protocol = { 'ws:': 'http:', 'wss:': 'https:', 'http:': 'http:', 'https:': 'https:' }[url.protocol];
  if (!protocol) throw new Error(`TC_URL must be a ws:// or wss:// url, not ${serverUrl}`);
  return `${protocol}//${url.host}`;
}

/** Runs one command against any FileStorage; resolves the lines to print. */
export async function runFileLinks(
  files: FileStorage,
  command: Exclude<FileLinksCommand, { command: 'help' }>,
  newId: () => string = newFileId,
): Promise<string[]> {
  if (command.command === 'delete') {
    await files.deleteFile(command.fileId);
    return [`deleted ${command.fileId} (if it was there)`];
  }
  const fileId = newId();
  const { size, expiresInSeconds } = command;
  const upload = await files.createUploadLink(fileId, { size, expiresInSeconds });
  const download = await files.createDownloadLink(fileId, { expiresInSeconds });
  const until = (epoch: number) => new Date(epoch * 1000).toISOString();
  return [
    `file id   ${fileId}`,
    `upload    (PUT, exactly ${size} bytes, until ${until(upload.expiresAt)})`,
    `  ${upload.url}`,
    `download  (GET, until ${until(download.expiresAt)})`,
    `  ${download.url}`,
    '',
    // Quoted: the links have & in them, which the shell would take for itself.
    'try:',
    `  curl -fT ./test.png '${upload.url}'`,
    `  curl -fo ./output '${download.url}'`,
    `  npm run file-links -- --delete ${fileId}`,
  ];
}

async function main(): Promise<void> {
  let command: FileLinksCommand;
  try {
    command = parseFileLinksArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(1);
  }
  if (command.command === 'help') {
    console.log(USAGE);
    return;
  }
  const files = new LocalFileStorage({
    root: resolve(process.env.TC_FILES ?? './.tc-files'),
    baseUrl: filesBaseUrl(process.env.TC_URL ?? 'ws://127.0.0.1:8787'),
  });
  for (const line of await runFileLinks(files, command)) console.log(line);
}

if (process.argv[1]?.endsWith('file-links.ts')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
