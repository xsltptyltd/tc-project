// Sending a file between contacts (D22, D24): the sender asks for an upload link, for one
// receiver or several; each receiver asks for its own download link, until it says it has
// the file. Only between contacts (D19). The links here come from a stand-in storage;
// real links are tested in file-storage-contract.test.ts, the whole path in tc-client's
// e2e-files.test.ts.
import { describe, expect, it } from 'vitest';
import {
  FILE_DOWNLOAD_LINK_TTL_SECONDS,
  FILE_DOWNLOAD_LINKS_MAX,
  FILE_LINK_TTL_SECONDS,
  MESSAGE_TTL_SECONDS,
  type ServerEvent,
} from 'tc-protocol';
import { onConnect } from '../src/core/connections';
import { isFileId } from '../src/core/files';
import { onMessage } from '../src/core/router';
import { newDevice, testDeps } from './helpers';

const NOW = 1_800_000_000;
const DAY = MESSAGE_TTL_SECONDS;
const alice = newDevice().deviceId;
const bob = newDevice().deviceId;
const carol = newDevice().deviceId;
const dave = newDevice().deviceId;

const uploadLink = (to: string[], size = 2048) => JSON.stringify({ action: 'upload_link', to, size });
const downloadLink = (fileId: string) => JSON.stringify({ action: 'download_link', fileId });
const fileAck = (fileId: string) => JSON.stringify({ action: 'file_ack', fileId });
const fileInvalid = { type: 'error', code: 'file_invalid' };

/** Alice, Bob, Carol and Dave connected; Alice is a contact of each of the others. */
async function world(options: Parameters<typeof testDeps>[0] = {}) {
  const t = testDeps({ now: NOW, ...options });
  for (const other of [bob, carol, dave]) t.store.addContact(alice, other);
  await onConnect(t.deps, 'conn-a', alice);
  await onConnect(t.deps, 'conn-b', bob);
  await onConnect(t.deps, 'conn-c', carol);
  await onConnect(t.deps, 'conn-d', dave);
  return t;
}
type World = Awaited<ReturnType<typeof world>>;

/** The last event posted to a connection. */
const last = (t: World, connectionId: string) => t.eventsFor(connectionId).at(-1);

/** Alice asks for an upload link for `to`; resolves her answer. */
async function aliceSends(t: World, to: string[] = [bob], size = 2048) {
  await onMessage(t.deps, 'conn-a', uploadLink(to, size));
  return last(t, 'conn-a') as Extract<ServerEvent, { type: 'upload_link' }>;
}

/** Whether `connectionId` is given a download link for `fileId` now. */
async function canDownload(t: World, connectionId: string, fileId: string): Promise<boolean> {
  await onMessage(t.deps, connectionId, downloadLink(fileId));
  return last(t, connectionId)?.type === 'download_link';
}

describe('an upload link', () => {
  it('is given for a contact: a new file id, a link taking exactly the size asked, for two minutes', async () => {
    const t = await world();
    const answer = await aliceSends(t, [bob], 2048);
    expect(answer).toEqual({
      type: 'upload_link',
      fileId: answer.fileId,
      to: [bob],
      size: 2048,
      url: `https://files.test/upload/${answer.fileId}?size=2048&until=${NOW + FILE_LINK_TTL_SECONDS}`,
      expiresIn: FILE_LINK_TTL_SECONDS,
    });
    expect(isFileId(answer.fileId)).toBe(true);
    expect(t.fileStorage.uploads).toEqual([
      { fileId: answer.fileId, size: 2048, expiresAt: NOW + FILE_LINK_TTL_SECONDS },
    ]);
  });

  it('records the file for as long as a message may wait — the link is short, the file is not', async () => {
    const t = await world();
    await onMessage(t.deps, 'conn-a', JSON.stringify({ action: 'upload_link', to: [bob], size: 10, from: carol }));
    const { fileId } = last(t, 'conn-a') as Extract<ServerEvent, { type: 'upload_link' }>;
    // The sender taken from the connection; the receivers from the frame.
    expect(t.store.files.get(fileId)).toEqual({ fileId, from: alice, to: [bob], size: 10, expiresAt: NOW + DAY });
  });

  it('is one upload for several receivers, each with a grant of its own', async () => {
    const t = await world();
    const answer = await aliceSends(t, [bob, carol, dave]);
    expect(answer.to).toEqual([bob, carol, dave]);
    expect(t.fileStorage.uploads).toHaveLength(1);
    expect([...t.store.waiting.get(answer.fileId)!]).toEqual([bob, carol, dave]);
  });

  it('is a new file every time', async () => {
    const t = await world();
    const first = await aliceSends(t);
    const second = await aliceSends(t);
    expect(first.fileId).not.toBe(second.fileId);
  });

  it('lasts as long as the backend’s setting says — never past the file', async () => {
    const t = await world({ fileLinkTtlSeconds: 30 });
    expect((await aliceSends(t)).expiresIn).toBe(30);
    const short = await world({ fileLinkTtlSeconds: 30, messageTtlSeconds: 5 });
    expect((await aliceSends(short)).expiresIn).toBe(5);
  });

  it('tells the receivers nothing: no event reaches them (D14)', async () => {
    const t = await world();
    await aliceSends(t, [bob, carol]);
    expect(t.eventsFor('conn-b')).toEqual([]);
    expect(t.eventsFor('conn-c')).toEqual([]);
  });

  it('is refused, whole, if any receiver is not a contact — nothing recorded or signed', async () => {
    const t = await world();
    // Bob and Carol are not contacts of each other.
    await onMessage(t.deps, 'conn-b', uploadLink([alice, carol]));
    expect(t.eventsFor('conn-b')).toEqual([{ type: 'error', code: 'not_a_contact' }]);
    expect(t.store.files.size).toBe(0);
    expect(t.fileStorage.uploads).toEqual([]);
  });

  it('is refused to send oneself a file', async () => {
    const t = await world();
    await onMessage(t.deps, 'conn-a', uploadLink([alice]));
    expect(last(t, 'conn-a')).toEqual({ type: 'error', code: 'not_a_contact' });
  });

  it.each([
    ['no bytes', { action: 'upload_link', to: [bob], size: 0 }],
    ['part of a byte', { action: 'upload_link', to: [bob], size: 1.5 }],
    ['over 5 GiB', { action: 'upload_link', to: [bob], size: 5 * 1024 ** 3 + 1 }],
    ['nobody to send to', { action: 'upload_link', to: [], size: 10 }],
    ['a receiver named twice', { action: 'upload_link', to: [bob, bob], size: 10 }],
    ['a receiver not in a list', { action: 'upload_link', to: bob, size: 10 }],
    ['over fifty receivers', { action: 'upload_link', to: Array.from({ length: 51 }, () => newDevice().deviceId), size: 10 }],
  ])('is refused as a bad request for %s', async (_label, frame) => {
    const t = await world();
    await onMessage(t.deps, 'conn-a', JSON.stringify(frame));
    expect(t.eventsFor('conn-a')).toEqual([{ type: 'error', code: 'bad_request' }]);
    expect(t.store.files.size).toBe(0);
  });
});

describe('a download link', () => {
  it('is given to a receiver: who sent it, its size, a link for half a minute', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob], 2048);
    t.clock.now = NOW + 3600; // an hour later: Bob was offline
    await onMessage(t.deps, 'conn-b', downloadLink(fileId));
    expect(last(t, 'conn-b')).toEqual({
      type: 'download_link',
      fileId,
      from: alice,
      size: 2048,
      url: `https://files.test/download/${fileId}?until=${NOW + 3600 + FILE_DOWNLOAD_LINK_TTL_SECONDS}`,
      expiresIn: FILE_DOWNLOAD_LINK_TTL_SECONDS,
    });
  });

  it('still comes a day less a second after the upload — and never lasts past the file', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    t.clock.now = NOW + DAY - 30;
    await onMessage(t.deps, 'conn-b', downloadLink(fileId));
    expect(last(t, 'conn-b')).toMatchObject({ type: 'download_link', expiresIn: 30 });
  });

  it('is shorter than an upload link, whatever the backend’s setting for links (D27)', async () => {
    const t = await world({ fileLinkTtlSeconds: 300 });
    const { fileId, expiresIn } = await aliceSends(t);
    expect(expiresIn).toBe(300);
    await onMessage(t.deps, 'conn-b', downloadLink(fileId));
    expect(last(t, 'conn-b')).toMatchObject({ type: 'download_link', expiresIn: FILE_DOWNLOAD_LINK_TTL_SECONDS });
  });

  it('is given a few times for one file, then refused like any other, and nothing more is signed (D27)', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    for (let n = 0; n < FILE_DOWNLOAD_LINKS_MAX; n++) expect(await canDownload(t, 'conn-b', fileId)).toBe(true);
    expect(await canDownload(t, 'conn-b', fileId)).toBe(false);
    expect(last(t, 'conn-b')).toEqual(fileInvalid);
    expect(t.fileStorage.downloads).toHaveLength(FILE_DOWNLOAD_LINKS_MAX);
    // Still refused later: the count is for the file, not for a period.
    t.clock.now = NOW + 3600;
    expect(await canDownload(t, 'conn-b', fileId)).toBe(false);
  });

  it('is counted for each receiver apart, and for each file apart (D27)', async () => {
    const t = await world();
    const shared = await aliceSends(t, [bob, carol]);
    const other = await aliceSends(t, [bob]);
    for (let n = 0; n < FILE_DOWNLOAD_LINKS_MAX; n++) await canDownload(t, 'conn-b', shared.fileId);
    expect(await canDownload(t, 'conn-b', shared.fileId)).toBe(false);
    expect(await canDownload(t, 'conn-c', shared.fileId)).toBe(true);
    expect(await canDownload(t, 'conn-b', other.fileId)).toBe(true);
  });

  it('is not counted when it is refused: a stranger asking uses up nobody’s links (D27)', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    for (let n = 0; n < 10; n++) expect(await canDownload(t, 'conn-c', fileId)).toBe(false);
    for (let n = 0; n < FILE_DOWNLOAD_LINKS_MAX; n++) expect(await canDownload(t, 'conn-b', fileId)).toBe(true);
  });

  it('is refused once the file has expired, and nothing is signed', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    t.clock.now = NOW + DAY;
    await onMessage(t.deps, 'conn-b', downloadLink(fileId));
    expect(last(t, 'conn-b')).toEqual(fileInvalid);
    expect(t.fileStorage.downloads).toEqual([]);
  });

  it('is refused to the sender: only receivers download', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    expect(await canDownload(t, 'conn-a', fileId)).toBe(false);
    expect(last(t, 'conn-a')).toEqual(fileInvalid);
  });

  it('is refused to anyone it was not sent to, even another contact of the sender', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob]);
    expect(await canDownload(t, 'conn-c', fileId)).toBe(false);
    expect(t.fileStorage.downloads).toEqual([]);
  });

  it('is refused for a file that was never sent', async () => {
    const t = await world();
    expect(await canDownload(t, 'conn-b', 'F'.repeat(43))).toBe(false);
  });

  it('tells the sender nothing: no event reaches Alice (D14)', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    const before = t.eventsFor('conn-a').length;
    await onMessage(t.deps, 'conn-b', downloadLink(fileId));
    expect(t.eventsFor('conn-a')).toHaveLength(before);
  });
});

describe('a receiver that has the file (file_ack)', () => {
  it('gets no link for it again, and is answered the same whatever there was', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    expect(await canDownload(t, 'conn-b', fileId)).toBe(true);
    await onMessage(t.deps, 'conn-b', fileAck(fileId));
    expect(last(t, 'conn-b')).toEqual({ type: 'file_acked', fileId });
    expect(await canDownload(t, 'conn-b', fileId)).toBe(false);
    // Again, or for a file it never had: the same answer.
    for (const id of [fileId, 'F'.repeat(43)]) {
      await onMessage(t.deps, 'conn-b', fileAck(id));
      expect(last(t, 'conn-b')).toEqual({ type: 'file_acked', fileId: id });
    }
  });

  it('was the last one waiting: the file is deleted, bytes and record', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob]);
    await onMessage(t.deps, 'conn-b', fileAck(fileId));
    expect(t.fileStorage.deleted).toEqual([fileId]);
    expect(t.store.files.has(fileId)).toBe(false);
  });

  it('tells the sender nothing (D14)', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t);
    const before = t.eventsFor('conn-a').length;
    await onMessage(t.deps, 'conn-b', fileAck(fileId));
    expect(t.eventsFor('conn-a')).toHaveLength(before);
  });

  it('cannot release anyone else’s grant: not the sender, not a stranger to the file', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob]);
    await onMessage(t.deps, 'conn-a', fileAck(fileId));
    await onMessage(t.deps, 'conn-c', fileAck(fileId));
    expect(await canDownload(t, 'conn-b', fileId)).toBe(true);
    expect(t.fileStorage.deleted).toEqual([]);
  });
});

describe('a file shared by several receivers (D24)', () => {
  it('stays for those still waiting, while those who have it can no longer download it', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob, carol, dave]);

    await onMessage(t.deps, 'conn-b', fileAck(fileId));
    expect(await canDownload(t, 'conn-b', fileId)).toBe(false);
    expect(await canDownload(t, 'conn-c', fileId)).toBe(true);
    expect(await canDownload(t, 'conn-d', fileId)).toBe(true);
    expect(t.fileStorage.deleted).toEqual([]); // the bytes stay where they are

    await onMessage(t.deps, 'conn-c', fileAck(fileId));
    expect(await canDownload(t, 'conn-c', fileId)).toBe(false);
    expect(await canDownload(t, 'conn-d', fileId)).toBe(true);
    expect(t.fileStorage.deleted).toEqual([]);

    // The last one: now it goes.
    await onMessage(t.deps, 'conn-d', fileAck(fileId));
    expect(await canDownload(t, 'conn-d', fileId)).toBe(false);
    expect(t.fileStorage.deleted).toEqual([fileId]);
  });

  it('stays a day for a receiver who never says it has it, then goes for everyone', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob, carol]);
    await onMessage(t.deps, 'conn-b', fileAck(fileId));
    t.clock.now = NOW + DAY - 1;
    expect(await canDownload(t, 'conn-c', fileId)).toBe(true);
    t.clock.now = NOW + DAY;
    expect(await canDownload(t, 'conn-c', fileId)).toBe(false);
  });
});

describe('removing a contact (D5, D21)', () => {
  it('ends the grants between the two, whoever removed whom, and deletes what nobody else waits for', async () => {
    for (const [remover, removed] of [['conn-a', bob], ['conn-b', alice]] as const) {
      const t = await world();
      const { fileId } = await aliceSends(t, [bob]);
      await onMessage(t.deps, remover, JSON.stringify({ action: 'remove', contact: removed }));
      expect(await canDownload(t, 'conn-b', fileId)).toBe(false);
      expect(t.fileStorage.deleted).toEqual([fileId]);
    }
  });

  it('leaves a shared file to the others', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob, carol]);
    await onMessage(t.deps, 'conn-b', JSON.stringify({ action: 'remove', contact: alice }));
    expect(await canDownload(t, 'conn-c', fileId)).toBe(true);
    expect(t.fileStorage.deleted).toEqual([]);
  });

  it('ends files in both directions', async () => {
    const t = await world();
    const fromAlice = (await aliceSends(t, [bob])).fileId;
    await onMessage(t.deps, 'conn-b', uploadLink([alice]));
    const fromBob = (last(t, 'conn-b') as Extract<ServerEvent, { type: 'upload_link' }>).fileId;
    await onMessage(t.deps, 'conn-a', JSON.stringify({ action: 'remove', contact: bob }));
    expect(t.fileStorage.deleted.sort()).toEqual([fromAlice, fromBob].sort());
  });
});

describe('a backend with nowhere to keep files', () => {
  it('answers files_unavailable to both kinds of link, and records nothing', async () => {
    const t = await world({ withFiles: false });
    await onMessage(t.deps, 'conn-a', uploadLink([bob]));
    await onMessage(t.deps, 'conn-b', downloadLink('F'.repeat(43)));
    expect(t.eventsFor('conn-a')).toEqual([{ type: 'error', code: 'files_unavailable' }]);
    expect(t.eventsFor('conn-b')).toEqual([{ type: 'error', code: 'files_unavailable' }]);
    expect(t.store.files.size).toBe(0);
  });
});

describe('the in-memory store', () => {
  it('sweeps a file away once it expires, with its grants', async () => {
    const t = await world();
    const { fileId } = await aliceSends(t, [bob, carol]);
    t.store.sweep(NOW + DAY - 1);
    expect(t.store.files.size).toBe(1);
    t.store.sweep(NOW + DAY);
    expect(t.store.files.size).toBe(0);
    expect(t.store.waiting.has(fileId)).toBe(false);
  });
});
