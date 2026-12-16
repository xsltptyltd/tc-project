// The invitations a device holds, and the groups it is in (design/DECISIONS.md D28): small
// records in a small storage, read afresh each time.
import { beforeAll, describe, expect, it } from 'vitest';
import { generateIdentity, init, newGroupId } from 'tc-crypto';
import { MESSAGE_TTL_SECONDS } from 'tc-protocol';
import {
  groupKey,
  INVITATION_KEEP_SECONDS,
  INVITATION_PAGE_TAGS,
  memoryGroupBook,
  memoryInvitationBook,
  memoryStorage,
  stateOfInvitation,
  storedGroupBook,
  storedInvitationBook,
  type StoredInvitation,
} from '../src';

beforeAll(() => init());

const NOW = 1_800_000_000;
const device = () => generateIdentity().deviceId;
const invitation = (extra: Partial<StoredInvitation> = {}): StoredInvitation => ({
  creator: device(),
  id: newGroupId(),
  messageId: 'm1',
  receivedAt: NOW,
  tags: ['t1', 't2', 't3'],
  status: 'invited',
  ...extra,
});

describe('stateOfInvitation', () => {
  it('is what the person did, or how it ended — and expired if it was still waiting when the day passed', () => {
    expect(stateOfInvitation(invitation(), NOW)).toBe('invited');
    expect(stateOfInvitation(invitation(), NOW + MESSAGE_TTL_SECONDS - 1)).toBe('invited');
    expect(stateOfInvitation(invitation(), NOW + MESSAGE_TTL_SECONDS)).toBe('expired');
    expect(stateOfInvitation(invitation({ status: 'joined' }), NOW + MESSAGE_TTL_SECONDS)).toBe('expired');
    for (const status of ['declined', 'cannot_join', 'created', 'cancelled'] as const) {
      expect(stateOfInvitation(invitation({ status }), NOW + 5 * MESSAGE_TTL_SECONDS)).toBe(status);
    }
  });
});

describe('an invitation book', () => {
  it('keeps what it is given, and says it is new once', async () => {
    const book = memoryInvitationBook(groupKey, { now: () => NOW });
    const i = invitation();
    expect(await book.add(i)).toBe(true);
    expect(await book.add({ ...i, messageId: 'again', status: 'joined' })).toBe(false); // the same group, sent again
    expect(await book.list()).toEqual([i]);
    expect(await book.get(i.creator, i.id)).toEqual(i);
    expect(await book.get(device(), i.id)).toBeUndefined(); // another creator's, with the same id
  });

  it('two creators\' groups do not meet, whatever their ids', async () => {
    const book = memoryInvitationBook(groupKey, { now: () => NOW });
    const id = newGroupId();
    const [a, b] = [invitation({ id }), invitation({ id })];
    await book.add(a);
    expect(await book.add(b)).toBe(true);
    expect(await book.list()).toHaveLength(2);
  });

  it('moves it from one state to another, only from the ones asked', async () => {
    const book = memoryInvitationBook(groupKey, { now: () => NOW });
    const i = invitation();
    await book.add(i);

    expect(await book.move(i.creator, i.id, ['joined'], 'created')).toBeUndefined();
    expect(await book.move(i.creator, i.id, ['invited'], 'joined')).toEqual({ ...i, status: 'joined' });
    expect(await book.move(i.creator, i.id, ['invited'], 'declined')).toBeUndefined(); // answered once
    expect((await book.get(i.creator, i.id))?.status).toBe('joined');
    expect(await book.move(device(), i.id, ['joined'], 'created')).toBeUndefined();
  });

  it('forgets a contact\'s invitations, and only theirs', async () => {
    const book = memoryInvitationBook(groupKey, { now: () => NOW });
    const [a, b] = [invitation(), invitation()];
    await book.add(a);
    await book.add(b);
    await book.forget(a.creator);
    expect(await book.list()).toEqual([b]);
  });

  it('keeps them two days, and the last forty', async () => {
    let now = NOW;
    const book = memoryInvitationBook(groupKey, { capacity: 3, now: () => now });
    const all = Array.from({ length: 5 }, () => invitation());
    for (const i of all) await book.add(i);
    expect((await book.list()).map((i) => i.id)).toEqual(all.slice(2).map((i) => i.id));
    now = NOW + INVITATION_KEEP_SECONDS;
    expect(await book.list()).toEqual([]);
  });

  it('in values a phone can hold, with the most tags, and nothing of a forgotten one left', async () => {
    const storage = memoryStorage();
    const book = storedInvitationBook(storage, groupKey, { now: () => NOW });
    const i = invitation({ tags: Array.from({ length: 51 }, (_, n) => `${n}`.padEnd(43, 'x')) });
    await book.add(i);
    for (const value of storage.values.values()) expect(value.length).toBeLessThan(2000);
    expect([...storage.values.keys()].filter((k) => k.split('.').length === 4)).toHaveLength(Math.ceil(51 / INVITATION_PAGE_TAGS));
    await book.forget(i.creator);
    expect([...storage.values.keys()]).toEqual(['tc.invitations.head']);
  });

  it('does not keep the creator\'s device id where anyone reads keys: only in the record', async () => {
    const storage = memoryStorage();
    const i = invitation();
    await storedInvitationBook(storage, groupKey, { now: () => NOW }).add(i);
    expect([...storage.values.keys()].some((k) => k.includes(i.creator))).toBe(false);
  });

  it('is the same from one book to another on the same storage, and after a restart', async () => {
    const storage = memoryStorage();
    const i = invitation();
    await storedInvitationBook(storage, groupKey, { now: () => NOW }).add(i);
    const other = storedInvitationBook(storage, groupKey, { now: () => NOW });
    await other.move(i.creator, i.id, ['invited'], 'joined');
    expect((await storedInvitationBook(storage, groupKey, { now: () => NOW }).get(i.creator, i.id))?.status).toBe('joined');
  });
});

describe('a group book', () => {
  const group = (roster: string[], creator = roster[0]!) => ({ id: newGroupId(), creator, createdAt: NOW, roster });

  it('keeps a group once, with its people in the creator\'s order', async () => {
    const book = memoryGroupBook(groupKey);
    const [a, b, c] = [device(), device(), device()];
    const g = group([a, b, c]);
    expect(await book.add(g)).toBe(true);
    expect(await book.add({ ...g, roster: [a, b] })).toBe(false);
    expect(await book.list()).toMatchObject([g]);
  });

  it('gives each a handle of its own, which holds whoever made it goes', async () => {
    const book = memoryGroupBook(groupKey);
    const [a, b, c] = [device(), device(), device()];
    await book.add(group([a, b, c]));
    const [before] = await book.list();
    await book.dropMember(before!.ref, a);
    expect((await book.list())[0]!.ref).toBe(before!.ref);
  });

  it('does not forget: a group lasts', async () => {
    const book = memoryGroupBook(groupKey);
    const g = group([device(), device(), device()]);
    await book.add(g);
    expect(await book.list()).toMatchObject([g]);
  });

  it('takes a member out of the list, and out of "who made it" if it was them', async () => {
    const book = memoryGroupBook(groupKey);
    const [a, b, c] = [device(), device(), device()];
    await book.add(group([a, b, c]));
    const ref = (await book.list())[0]!.ref;
    await book.dropMember(ref, c);
    expect((await book.list())[0]).toMatchObject({ roster: [a, b], creator: a });
    await book.dropMember(ref, a);
    // on its own, it is no group
    expect(await book.list()).toEqual([]);
  });

  it('a group whose creator goes stays, and no longer says who made it', async () => {
    const book = memoryGroupBook(groupKey);
    const [a, b, c] = [device(), device(), device()];
    await book.add(group([a, b, c]));
    await book.dropMember((await book.list())[0]!.ref, a);
    expect(await book.list()).toEqual([{ ref: expect.any(String), id: expect.any(String), createdAt: NOW, roster: [b, c], announced: false }]);
    expect((await book.list())[0]).not.toHaveProperty('creator');
  });

  it('does nothing for someone who is not in it, or a group it does not have', async () => {
    const book = memoryGroupBook(groupKey);
    const g = group([device(), device(), device()]);
    await book.add(g);
    const ref = (await book.list())[0]!.ref;
    await book.dropMember(ref, device());
    await book.dropMember('no such group', g.roster[0]!);
    await book.remove('no such group');
    expect(await book.list()).toMatchObject([g]);
  });

  it('removes a group with everything of it', async () => {
    const storage = memoryStorage();
    const book = storedGroupBook(storage, groupKey);
    await book.add(group(Array.from({ length: 20 }, device)));
    await book.remove((await book.list())[0]!.ref);
    expect(await book.list()).toEqual([]);
    expect([...storage.values.keys()]).toEqual(['tc.members.head']);
  });

  it('in values a phone can hold, with the most people', async () => {
    const storage = memoryStorage();
    const book = storedGroupBook(storage, groupKey);
    await book.add(group(Array.from({ length: 51 }, device)));
    for (const value of storage.values.values()) expect(value.length).toBeLessThan(2000);
  });
});
