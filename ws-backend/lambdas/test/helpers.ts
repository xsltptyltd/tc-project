import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  authSigningString,
  FILE_LINK_TTL_SECONDS,
  formatAuthToken,
  INVITATION_TTL_SECONDS,
  MESSAGE_TTL_SECONDS,
  type ServerEvent,
} from 'tc-protocol';
import { MemoryStore } from '../src/adapters/memory-store';
import type { Deps, FileStorage } from '../src/core/ports';

export interface TestDevice {
  deviceId: string;
  privateKey: KeyObject;
}

export function newDevice(): TestDevice {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // The JWK "x" field is the raw public key in base64url, which is exactly a device id.
  return { deviceId: publicKey.export({ format: 'jwk' }).x as string, privateKey };
}

export function authToken(device: TestDevice, ts: number, claimedId = device.deviceId): string {
  const sig = sign(null, Buffer.from(authSigningString(claimedId, ts)), device.privateKey);
  return formatAuthToken({ deviceId: claimedId, ts, sig: sig.toString('base64url') });
}

/**
 * A FileStorage that only makes links — plain strings saying what they are for — and
 * remembers what it was asked. For the logic; the links themselves are tested against
 * the real storages in file-storage-contract.test.ts.
 */
export function fakeFileStorage(now: () => number) {
  const uploads: Array<{ fileId: string; size: number; expiresAt: number }> = [];
  const downloads: Array<{ fileId: string; expiresAt: number }> = [];
  const deleted: string[] = [];
  const files: FileStorage = {
    async createUploadLink(fileId, { size, expiresInSeconds }) {
      const expiresAt = now() + expiresInSeconds;
      uploads.push({ fileId, size, expiresAt });
      return { url: `https://files.test/upload/${fileId}?size=${size}&until=${expiresAt}`, expiresAt };
    },
    async createDownloadLink(fileId, { expiresInSeconds }) {
      const expiresAt = now() + expiresInSeconds;
      downloads.push({ fileId, expiresAt });
      return { url: `https://files.test/download/${fileId}?until=${expiresAt}`, expiresAt };
    },
    async deleteFile(fileId) {
      deleted.push(fileId);
    },
  };
  return { files, uploads, downloads, deleted };
}

/**
 * Deps with an in-memory store and a transport that records what was posted.
 * `clock.now` is the current time in epoch seconds, shared by the deps and the store's
 * sweeper; tests may move it.
 */
export function testDeps({
  now = 1_800_000_000,
  messageTtlSeconds = MESSAGE_TTL_SECONDS,
  invitationTtlSeconds = INVITATION_TTL_SECONDS,
  fileLinkTtlSeconds = FILE_LINK_TTL_SECONDS,
  /** Devices that start as contacts of each other, every pair of them (D19). */
  contacts = [] as string[],
  /** Whether the backend has somewhere to keep files. */
  withFiles = true,
} = {}) {
  const clock = { now };
  const fileStorage = fakeFileStorage(() => clock.now);
  const store = new MemoryStore(() => clock.now);
  for (const a of contacts) for (const b of contacts) if (a < b) store.addContact(a, b);
  const posted: Array<{ connectionId: string; event: ServerEvent }> = [];
  const gone = new Set<string>();
  let nextId = 1;
  const deps: Deps = {
    store,
    now: () => clock.now,
    newId: () => `m${nextId++}`,
    messageTtlSeconds,
    contacts: store,
    invitationTtlSeconds,
    fileLinkTtlSeconds,
    ...(withFiles && { files: fileStorage.files }),
    transport: {
      async post(connectionId, event) {
        if (gone.has(connectionId)) return false;
        posted.push({ connectionId, event });
        return true;
      },
    },
  };
  const eventsFor = (connectionId: string) =>
    posted.filter((p) => p.connectionId === connectionId).map((p) => p.event);
  return { deps, store, posted, gone, eventsFor, clock, fileStorage };
}
