// The FileStorage on S3 (design/DECISIONS.md D22, D25): files are objects in one bucket,
// under `files/<fileId>`, and links are S3 presigned URLs. Devices PUT and GET the bytes
// straight to S3; no Lambda is in their path. Making a link is a local computation — a
// signature with the Lambda's credentials — so it costs no request to S3.
//
//   upload link    PUT    signed with the Content-Length: exactly `size` bytes, no other
//   download link  GET
//   deleteFile     DeleteObject, which succeeds whether or not the object is there
//
// S3 checks everything a link allows: the signature (so nothing in the link can be
// changed), the method (a download link cannot upload), the expiry, and the length. The
// same contract as the local storage: test/file-storage-contract.test.ts runs against a
// local S3 (S3Proxy, local/s3proxy.ts), which checks them as S3 does.
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { checkFileId, checkLinkTtl, checkSize } from '../core/files';
import type { FileLink, FileStorage } from '../core/ports';

/** Where files go in the bucket: a prefix of their own, for the lifecycle rule (infra/s3). */
export const FILES_PREFIX = 'files/';

export interface S3FileStorageOptions {
  bucket: string;
  /** Defaults to the environment's (AWS_REGION in Lambda). */
  region?: string;
  /** Another S3 than AWS's — a local one, for development and tests. */
  endpoint?: string;
  /** Defaults to the environment's: the Lambda's role. */
  credentials?: { accessKeyId: string; secretAccessKey: string };
  /** `bucket` in the path rather than the host name: what a local S3 needs. */
  forcePathStyle?: boolean;
  /** epoch seconds; links are signed as of then, and expire from then */
  now?: () => number;
}

export class S3FileStorage implements FileStorage {
  readonly bucket: string;
  private readonly client: S3Client;
  private readonly now: () => number;

  constructor({ bucket, region, endpoint, credentials, forcePathStyle, now }: S3FileStorageOptions) {
    this.bucket = bucket;
    this.now = now ?? (() => Math.floor(Date.now() / 1000));
    this.client = new S3Client({
      ...(region && { region }),
      ...(endpoint && { endpoint }),
      ...(credentials && { credentials }),
      ...(forcePathStyle !== undefined && { forcePathStyle }),
      // Without this, the SDK signs a CRC32 checksum of an empty body into every upload
      // link — `x-amz-checksum-crc32` in its query — and S3 refuses any real body for not
      // matching it. The file's integrity is the check value's job (D23), not S3's.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async createUploadLink(
    fileId: string,
    { size, expiresInSeconds }: { size: number; expiresInSeconds: number },
  ): Promise<FileLink> {
    checkFileId(fileId);
    checkSize(size);
    checkLinkTtl(expiresInSeconds);
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: FILES_PREFIX + fileId, ContentLength: size });
    // The length is signed, so S3 takes exactly `size` bytes. Not a maximum: a presigned
    // PUT cannot say "at most" — only a presigned POST policy can, at the price of a form
    // upload instead of a plain PUT (D25).
    return this.sign(command, expiresInSeconds, new Set(['content-length']));
  }

  async createDownloadLink(fileId: string, { expiresInSeconds }: { expiresInSeconds: number }): Promise<FileLink> {
    checkFileId(fileId);
    checkLinkTtl(expiresInSeconds);
    return this.sign(new GetObjectCommand({ Bucket: this.bucket, Key: FILES_PREFIX + fileId }), expiresInSeconds);
  }

  async deleteFile(fileId: string): Promise<void> {
    checkFileId(fileId);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: FILES_PREFIX + fileId }));
  }

  private async sign(
    command: PutObjectCommand | GetObjectCommand,
    expiresInSeconds: number,
    signableHeaders?: Set<string>,
  ): Promise<FileLink> {
    const signedAt = this.now();
    const url = await getSignedUrl(this.client, command, {
      expiresIn: expiresInSeconds,
      // Signed as of our clock, so the link expires when `expiresAt` says.
      signingDate: new Date(signedAt * 1000),
      ...(signableHeaders && { signableHeaders }),
    });
    return { url, expiresAt: signedAt + expiresInSeconds };
  }
}
