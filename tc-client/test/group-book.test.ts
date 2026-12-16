// What a device keeps of a group it is in (design/DECISIONS.md D28, D29): the fingerprint of the
// list it accepted, a nickname on this device only, and whether it has told the others its list.
import { beforeAll, describe, expect, it } from 'vitest';
import { generateIdentity, init, newGroupId } from 'tc-crypto';
import { groupKey, memoryGroupBook, memoryStorage, storedGroupBook } from '../src';

beforeAll(() => init());

const device = () => generateIdentity().deviceId;
const made = () => {
  const [me, bob, carol] = [device(), device(), device()];
  return { me, bob, carol, group: { id: newGroupId(), creator: me, createdAt: 1_800_000_000, roster: [me, bob, carol], fingerprint: 'F'.repeat(43) } };
};

describe('the group book: fingerprint, nickname, announced', () => {
  it('keeps the fingerprint it was created with, and is not announced yet', async () => {
    const book = memoryGroupBook(groupKey);
    const { group } = made();
    await book.add(group);
    expect((await book.list())[0]).toMatchObject({ fingerprint: 'F'.repeat(43), announced: false });
    expect((await book.list())[0]!.nickname).toBeUndefined();
  });

  it('keeps a nickname, takes it away, and says when there is no such group', async () => {
    const book = memoryGroupBook(groupKey);
    const { group } = made();
    await book.add(group);
    const [{ ref }] = await book.list();

    expect(await book.setNickname(ref!, 'Climbing')).toBe(true);
    expect((await book.list())[0]!.nickname).toBe('Climbing');
    expect(await book.setNickname(ref!, undefined)).toBe(true);
    expect((await book.list())[0]!.nickname).toBeUndefined();
    expect(await book.setNickname('nope', 'x')).toBe(false);
  });

  it('records that the others were told, once; and the fingerprint and nickname stay whoever leaves', async () => {
    const storage = memoryStorage();
    const book = storedGroupBook(storage, groupKey);
    const { group, me, bob, carol } = made();
    const dee = device();
    await book.add({ ...group, roster: [...group.roster, dee] });
    const [{ ref }] = await book.list();
    await book.setNickname(ref!, 'Climbing');
    await book.markAnnounced(ref!);
    await book.markAnnounced(ref!);

    await book.dropMember(ref!, me); // the creator goes: the group stays, and no longer says who made it
    await book.dropMember(ref!, bob);

    // read afresh from the storage, as another process would
    const again = (await storedGroupBook(storage, groupKey).list())[0]!;
    expect(again).toMatchObject({ roster: [carol, dee], nickname: 'Climbing', announced: true, fingerprint: 'F'.repeat(43) });
  });

  it('a group from before fingerprints has none, and is never compared', async () => {
    const book = memoryGroupBook(groupKey);
    const { group } = made();
    const { fingerprint: _none, ...old } = group;
    await book.add(old);
    expect((await book.list())[0]!.fingerprint).toBeUndefined();
  });
});
