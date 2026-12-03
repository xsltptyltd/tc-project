// The file exchange, run for real: five profiles in a temporary directory, sending files
// through a local server and its file links — with the server's store in memory, and
// with the DynamoDB store the Lambdas use, talking to the stand-in client.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { DynamoStore } from '../../ws-backend/lambdas/src/adapters/dynamodb-store';
import type { ContactStore, Store } from '../../ws-backend/lambdas/src/core/ports';
import { FakeDynamoDB } from '../../ws-backend/lambdas/test/fake-dynamodb';
import { Profiles } from '../src/profile';
import { simulateFileExchange, type FileExchangeResult } from '../src/simulate-file-exchange';

const backends: Array<[string, () => (Store & ContactStore) | undefined]> = [
  ['in memory', () => undefined],
  ['on DynamoDB (stand-in client)', () => new DynamoStore('table', new FakeDynamoDB(25))],
];

describe.each(backends)('npm run simulate-file-exchange, with the server %s', (_name, store) => {
  let server: LocalServer<Store & ContactStore>;
  let dir: string;
  let filesRoot: string;
  let profiles: Profiles;
  let result: FileExchangeResult;
  const lines: string[] = [];

  beforeAll(async () => {
    await init();
    dir = mkdtempSync(join(tmpdir(), 'tc-simulation-'));
    filesRoot = join(dir, 'files');
    server = await startLocalServer(0, '127.0.0.1', { store: store(), filesRoot });
    profiles = new Profiles(join(dir, 'profiles'));
    result = await simulateFileExchange({ url: server.url, profiles, seed: 7, log: (line) => lines.push(line) });
  }, 60_000);

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('makes five people, marked as simulated, contacts of each other but for two', () => {
    expect(result.people.map((p) => p.name)).toEqual(['nora', 'oscar', 'priya', 'quinn', 'rosa']);
    for (const person of result.people) {
      expect(profiles.load(person.name)).toMatchObject({ initials: person.initials, simulated: true });
    }
    expect(result.contacts).toBe(9); // ten pairs, less quinn and rosa
  });

  it('sends its files — some to several people, each encrypted and uploaded once — all decrypted intact', () => {
    expect(result.files).toBe(13); // twelve, and the one shared step by step
    expect(result.deliveries).toBeGreaterThan(result.files); // some went to more than one
    expect(result.intact).toBe(result.deliveries);
    expect(lines.some((line) => /→ \w+, \w+/.test(line))).toBe(true); // a file with two receivers or more
  });

  it('keeps files for the one who is offline: they wait, and arrive when she is back', () => {
    expect(result.waited).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes('waiting for rosa'))).toHaveLength(result.waited);
    expect(lines).toContain(`rosa comes back: ${result.waited} files waited for her — all decrypted intact`);
  });

  it('follows a shared file: gone for the one who has it, kept for the other, deleted after the last', () => {
    const story = lines.slice(lines.findIndex((line) => line.includes('a file shared by')));
    expect(story[2]).toContain('asking again for it — file_invalid');
    expect(story[3]).toContain('the file stays where it is, for her');
    expect(story[4]).toContain('it is deleted at once; her link, not yet expired, gives 404');
  });

  it('tries what must be refused, and each is', () => {
    expect(result.refused).toEqual([
      'more bytes than asked for',
      'someone else’s file',
      'one’s own file',
      'a stranger',
      'a link edited by hand',
      'a file altered on the way',
      'another file made with the same key',
      'the wrong key',
      'a file from a removed contact',
    ]);
    expect(lines.join('\n')).not.toContain('PROBLEM');
  });

  it('leaves nothing on the server: each file deleted once its last receiver had it', () => {
    // Not by the sweeper: every file was received by all, or ended by a removed contact.
    expect(readdirSync(filesRoot).filter((name) => !name.startsWith('.'))).toEqual([]);
  });

  it('prints a pair that are still contacts to try it by hand', async () => {
    const hint = lines.find((line) => line.includes('npm run cli -- send-file'))!;
    const [, sender, label] = hint.match(/send-file (\w+) --to (\w+)/)!;
    const contact = await profiles.contactBook(sender!).list();
    expect(contact.some((c) => c.label === label)).toBe(true);
  });

  it('makes the same run from the same seed', async () => {
    const again: string[] = [];
    await simulateFileExchange({ url: server.url, profiles, seed: 7, log: (line) => again.push(line) });
    const shape = (all: string[]) => all.filter((line) => line.includes('bytes:'));
    expect(shape(again)).toEqual(shape(lines));
  }, 60_000);
});
