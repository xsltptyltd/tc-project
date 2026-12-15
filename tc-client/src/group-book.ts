// The groups this device is in (design/DECISIONS.md D28): a group that was *created* — every
// invitee joined, and the creator said so. This is what the proposals and the invitations
// become; those are forgotten after a day or two, and this is kept, since a group lasts.
//
// A group is its creator and its id, and the list of people in it, in the order the creator
// gave — this device itself among them, because the name of a group is made of everyone's
// names in that order (`groupNameOf`), and the device's own comes where it came. Device ids
// only, all of them contacts this device met in person (D20): a group is made of people
// who have all met each other, so each is one this device can write to.
//
// Nothing else: no name, which is made when it is shown, from this device's own names for
// people (D13); no messages — there are none kept, ever (D9). When a contact ends, it leaves
// the list, quietly (D21). Who goes with a contact that ends is the client's rule (D28): the one
// who removes leaves — unless they made the group, and then the other is taken out — and the
// book only does what it is told: `remove` a group, `dropMember` from one.
import type { DeviceId, GroupId } from 'tc-protocol';
import { recordStore } from './record-store';
import { memoryStorage } from './sent-book';
import type { KeyValueStorage } from './stored-book';
import type { GroupKey } from './invitation-book';

export interface Group {
  /** How this book finds it again: a handle that does not depend on who made it, who may go. */
  ref: string;
  id: GroupId;
  /** Who proposed it — unless they have stopped being a contact since (D21). */
  creator?: DeviceId;
  /** epoch seconds, this device's clock, when it was created */
  createdAt: number;
  /** Everyone, in the creator's order, this device included. */
  roster: DeviceId[];
}

export interface GroupBook {
  /** Keeps the group unless this device has that one already. Resolves whether it was new. */
  add(group: Omit<Group, 'ref' | 'creator'> & { creator: DeviceId }): Promise<boolean>;
  /** Oldest first. */
  list(): Promise<Group[]>;
  /** This device leaves the group, or is taken out of it: nothing of it is kept. */
  remove(ref: string): Promise<void>;
  /**
   * `deviceId` is no longer in the group — it left, or was taken out, or stopped being a
   * contact (D21): out of its list, quietly, and the group no longer says they made it if they
   * did. A group with nobody to write to is gone.
   */
  dropMember(ref: string, deviceId: DeviceId): Promise<void>;
}

/** How many groups a device can be in. */
export const GROUPS_REMEMBERED = 200;
/** People per page: a page stays under 2 kB. */
export const GROUP_PAGE_MEMBERS = 8;

interface Meta {
  id: GroupId;
  creator?: DeviceId;
  createdAt: number;
}

export function storedGroupBook(
  storage: KeyValueStorage,
  keyOf: GroupKey,
  { capacity = GROUPS_REMEMBERED, prefix = 'tc.members' }: { capacity?: number; prefix?: string } = {},
): GroupBook {
  // No `keepSeconds`: a group lasts.
  const store = recordStore<Meta, DeviceId>(storage, { prefix, capacity, perPage: GROUP_PAGE_MEMBERS });
  const toGroup = (key: string, meta: Meta, roster: DeviceId[]): Group => ({
    ref: key,
    id: meta.id,
    ...(meta.creator && { creator: meta.creator }),
    createdAt: meta.createdAt,
    roster,
  });
  return {
    add: (group) =>
      store.inTurn(async () => {
        const key = keyOf(group.creator, group.id);
        if (await store.read(key)) return false;
        await store.put(key, { id: group.id, creator: group.creator, createdAt: group.createdAt }, group.roster);
        return true;
      }),
    list: () => store.inTurn(async () => (await store.list()).map(({ key, meta, items }) => toGroup(key, meta, items))),
    remove: (ref) => store.inTurn(() => store.remove(ref)),
    dropMember: (ref, deviceId) =>
      store.inTurn(async () => {
        const found = await store.read(ref);
        if (!found || !found.items.includes(deviceId)) return;
        const roster = found.items.filter((d) => d !== deviceId);
        const { creator, ...rest } = found.meta;
        // On its own, it is no group: nothing to write to.
        if (roster.length <= 1) await store.remove(ref);
        else await store.write(ref, creator === deviceId ? rest : found.meta, roster);
      }),
  };
}

/** A GroupBook forgotten with this object: the default, and for tests. */
export function memoryGroupBook(keyOf: GroupKey, options: { capacity?: number } = {}): GroupBook {
  return storedGroupBook(memoryStorage(), keyOf, options);
}
