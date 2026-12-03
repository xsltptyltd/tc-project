// The file storage contract (file-storage-contract.ts), on the local storage: files in a
// directory, links answered by a server of its own.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFileStorage } from '../src/adapters/local-file-storage';
import { fileStorageContract, realNow, type FileStorageUnderTest } from './file-storage-contract';

/** The local storage in a fresh directory, answering its links on a port of its own. */
async function localStorage(): Promise<FileStorageUnderTest> {
  const root = mkdtempSync(join(tmpdir(), 'tc-files-'));
  const clock = { now: realNow() };
  let files: LocalFileStorage | undefined;
  const server: Server = createServer((req, res) => void files!.handle(req, res));
  server.on('checkContinue', (req, res) => void files!.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  files = new LocalFileStorage({ root, baseUrl: `http://127.0.0.1:${port}`, now: () => clock.now });
  return {
    files,
    clock,
    signatureParam: 'signature',
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

fileStorageContract('on the local filesystem', localStorage);
