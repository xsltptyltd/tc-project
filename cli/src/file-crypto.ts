// `cli encrypt-file` and `cli decrypt-file`: tc-crypto's file encryption (D23), on files on
// disk. Read and written a piece at a time, so a file of any size fits.
//
// What is written appears only once it is complete — and, decrypting, only once every
// piece and the check value have been verified: until then it is written aside, under a
// hidden name, and a file refused leaves nothing behind. Nothing is ever overwritten.
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, link, open, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { decryptFile, encryptedFileSize, encryptFile, newFileKey, type FileSecrets, type Source } from 'tc-crypto';
import { FILE_MAX_BYTES } from 'tc-protocol';

/** What `encrypt-file` names the encrypted file, unless told otherwise. */
export const ENCRYPTED_SUFFIX = '.enc';

export function encryptedPathFor(input: string): string {
  return `${input}${ENCRYPTED_SUFFIX}`;
}

/** `photo.png.enc` becomes `photo.png`; anything else gets `.dec` added. */
export function decryptedPathFor(input: string): string {
  return input.endsWith(ENCRYPTED_SUFFIX) && basename(input) !== ENCRYPTED_SUFFIX
    ? input.slice(0, -ENCRYPTED_SUFFIX.length)
    : `${input}.dec`;
}

/**
 * `--key` and `--check` always take a value, so the next word is it — even starting
 * with "-", as one key in 64 does, which the parser would otherwise take for an option.
 */
export function joinValues(args: string[], options: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (options.includes(args[i]!) && i + 1 < args.length) out.push(`${args[i]}=${args[++i]}`);
    else out.push(args[i]!);
  }
  return out;
}

/**
 * What the sender writes in a message to the receiver, for one file: everything the
 * receiver needs — steps 4 and 5 of D23. The message is encrypted like any other, so
 * the key stays between the two. Plain text for now: files are not part of the chat yet.
 */
export interface FileNote {
  fileId: string;
  key: string;
  check: string;
  /** the file's own size, decrypted */
  size?: number;
  /** the rest of the line */
  name?: string;
}

export function fileNote({ fileId, key, check, size, name }: FileNote): string {
  return [
    `file ${fileId} key ${key} check ${check}`,
    ...(size !== undefined ? [`size ${size}`] : []),
    ...(name !== undefined ? [`name ${name}`] : []),
  ].join(' ');
}

/** The note in a message's text, or undefined if it is not one. */
export function parseFileNote(text: string): FileNote | undefined {
  const id = '[A-Za-z0-9_-]{43}';
  const match = text
    .trim()
    .match(new RegExp(`^file (${id}) key (${id}) check (${id})(?: size (\\d+))?(?: name (.+))?$`));
  if (!match) return undefined;
  const [, fileId, key, check, size, name] = match;
  return {
    fileId: fileId!,
    key: key!,
    check: check!,
    ...(size !== undefined && { size: Number(size) }),
    ...(name !== undefined && { name }),
  };
}

/** A refusal to explain to the person, rather than a bug. */
export class FileCommandError extends Error {}

/**
 * Encrypts `input` into `output` with a new key. Resolves the key and the check value —
 * what the receiver needs — and both sizes: `encryptedSize` is what to ask an upload link
 * for.
 */
export async function encryptFileAt(
  input: string,
  output: string,
): Promise<FileSecrets & { size: number; encryptedSize: number }> {
  const size = await regularFileSize(input);
  if (encryptedFileSize(size) > FILE_MAX_BYTES) {
    throw new FileCommandError(`${input} is too large: files are limited to ${FILE_MAX_BYTES} bytes, encrypted`);
  }
  const key = newFileKey();
  const result = await writeAside(output, (write) => encryptFile(createReadStream(input), key, write));
  return { key, check: result.check, size: result.size, encryptedSize: result.encryptedSize };
}

/**
 * Decrypts `input` into `output`, if it is the file `secrets` are for. Rejects with
 * tc-crypto's `FileRejected`, having written nothing, if any piece was altered, anything
 * cut or added, or the check value does not match.
 */
export async function decryptFileAt(input: string, output: string, secrets: FileSecrets): Promise<{ size: number }> {
  await regularFileSize(input);
  return decryptToFile(createReadStream(input), output, secrets);
}

/**
 * Decrypts what comes from `source` — a file, a download — into `output`, which appears
 * only if everything verified, and never over an existing file.
 */
export function decryptToFile(source: Source, output: string, secrets: FileSecrets): Promise<{ size: number }> {
  return writeAside(output, (write) => decryptFile(source, secrets, write));
}

async function regularFileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new FileCommandError(`${path} is not a file`);
    return info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FileCommandError(`${path}: no such file`);
    throw error;
  }
}

/**
 * Runs `produce`, writing what it gives to a hidden file beside `output`, which becomes
 * `output` only if `produce` succeeds — and only if `output` does not exist: a hard link
 * fails rather than replace anything.
 */
async function writeAside<T>(output: string, produce: (write: (bytes: Uint8Array) => Promise<void>) => Promise<T>): Promise<T> {
  // Said before the work, not after: the link below is what makes it certain.
  if (await exists(output)) throw alreadyThere(output);
  const aside = join(dirname(output), `.${basename(output)}.${randomBytes(6).toString('hex')}.part`);
  const handle = await open(aside, 'wx', 0o600);
  try {
    const result = await produce(async (bytes) => {
      await handle.write(bytes);
    });
    await handle.close();
    try {
      await link(aside, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw alreadyThere(output);
      throw error;
    }
    return result;
  } finally {
    await handle.close().catch(() => {});
    await rm(aside, { force: true });
  }
}

const alreadyThere = (output: string) =>
  new FileCommandError(`${output} already exists: nothing was overwritten — choose another name with --out`);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
