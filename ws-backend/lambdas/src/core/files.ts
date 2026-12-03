// What every FileStorage agrees on, whatever it stores files in: how a file is named, and
// the limits on a link. The adapters check their arguments with these (D22).
import { randomBytes } from 'node:crypto';
import { FILE_MAX_BYTES, FileIdSchema, MESSAGE_TTL_SECONDS } from 'tc-protocol';

export { FILE_MAX_BYTES };
/**
 * The longest a FileStorage makes a link last: as long as a file may, which is as long as
 * a message (D8). The links the backend hands to devices are much shorter (D24).
 */
export const STORAGE_LINK_TTL_MAX_SECONDS = MESSAGE_TTL_SECONDS;

/** A new file id: 32 random bytes, base64url, so it cannot be guessed. */
export function newFileId(): string {
  return randomBytes(32).toString('base64url');
}

export function isFileId(value: string): boolean {
  return FileIdSchema.safeParse(value).success;
}

/** Throws a RangeError unless `fileId` is a file id: it becomes a path or an S3 key. */
export function checkFileId(fileId: string): void {
  if (!isFileId(fileId)) throw new RangeError('not a file id');
}

export function checkLinkTtl(expiresInSeconds: number): void {
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > STORAGE_LINK_TTL_MAX_SECONDS) {
    throw new RangeError(`a file link lasts a whole number of seconds, from 1 to ${STORAGE_LINK_TTL_MAX_SECONDS}`);
  }
}

export function checkSize(size: number): void {
  if (!Number.isInteger(size) || size < 1 || size > FILE_MAX_BYTES) {
    throw new RangeError(`a file is a whole number of bytes, from 1 to ${FILE_MAX_BYTES}`);
  }
}
