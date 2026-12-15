// The group invitations this device holds (design/DECISIONS.md D28): the ones it was asked
// and has not answered, and what came of the ones it did — until they are a day old.
//
// An invitation is not a message. A message is gone once the app has it (D9); an invitation
// must stay until the person answers it, since the screen does not fade it and the backend
// has forgotten it — it was acknowledged on arrival. So the device keeps it: who asked,
// which group, the list of tags the creator made it of, and where it stands. Nothing of what
// anyone said — there is no text in an invitation — and nothing once it is a day old: the
// creator's copy is gone by then too. A contact that ends takes its invitations with it
// (D21).
//
// What it says of the group is not kept, but worked out when asked, from the tags and this
// device's contacts as they are then (`examineInvitation`): the name follows nicknames, and
// whether it can be joined follows who is still a contact.
//
// A person answers once. `invited` becomes `joined` or `declined`; or, if the device saw at
// once that it has not met everyone, `cannot_join`, which it told the creator by itself.
// The creator's word that the group is `created` or `cancelled` comes later, to those who
// joined — or, for `cancelled`, to anyone still waiting.
import { MESSAGE_TTL_SECONDS, type DeviceId, type GroupId } from 'tc-protocol';
import { recordStore } from './record-store';
import { memoryStorage } from './sent-book';
import type { KeyValueStorage } from './stored-book';

export type InvitationStatus = 'invited' | 'joined' | 'declined' | 'cannot_join' | 'created' | 'cancelled';

/** `expired`: a day passed while it was still `invited` or `joined`: the group will not be made. */
export type InvitationState = InvitationStatus | 'expired';

export interface StoredInvitation {
  creator: DeviceId;
  id: GroupId;
  /** the message that carried it: the creator's copy of it is what a seen receipt names */
  messageId: string;
  /** epoch seconds, this device's clock */
  receivedAt: number;
  /** everyone in the group, by tag, the creator's order (`GroupInvitePayloadSchema`) */
  tags: string[];
  status: InvitationStatus;
}

export function stateOfInvitation(invitation: StoredInvitation, now: number): InvitationState {
  const waiting = invitation.status === 'invited' || invitation.status === 'joined';
  return waiting && now >= invitation.receivedAt + MESSAGE_TTL_SECONDS ? 'expired' : invitation.status;
}

export interface InvitationBook {
  /** Keeps the invitation unless this device holds that group's already. Resolves whether it was new. */
  add(invitation: StoredInvitation): Promise<boolean>;
  get(creator: DeviceId, id: GroupId): Promise<StoredInvitation | undefined>;
  /** Oldest first. */
  list(): Promise<StoredInvitation[]>;
  /**
   * Moves the invitation to `to` if it is now one of `from`. Resolves it as it is — or
   * undefined, changing nothing, if there is none, or it is not in one of those states.
   */
  move(creator: DeviceId, id: GroupId, from: InvitationStatus[], to: InvitationStatus): Promise<StoredInvitation | undefined>;
  /** A contact ended (D21): their invitations go. */
  forget(creator: DeviceId): Promise<void>;
}

/** How many invitations a device remembers. */
export const INVITATIONS_REMEMBERED = 40;
/** As long as the creator may still be waiting for an answer, and a result may still come. */
export const INVITATION_KEEP_SECONDS = 2 * MESSAGE_TTL_SECONDS;
/** Tags per page: a page stays under 2 kB. */
export const INVITATION_PAGE_TAGS = 8;

interface Meta {
  creator: DeviceId;
  id: GroupId;
  messageId: string;
  createdAt: number;
  status: InvitationStatus;
}

export interface StoredInvitationOptions {
  capacity?: number;
  prefix?: string;
  /** epoch seconds */
  now?: () => number;
}

/**
 * A key for a group in this device's storage: made of its creator and its id, so that two
 * creators' ids cannot meet, and without the creator's device id in it (D21).
 */
export type GroupKey = (creator: DeviceId, id: GroupId) => string;

export function storedInvitationBook(
  storage: KeyValueStorage,
  keyOf: GroupKey,
  { capacity = INVITATIONS_REMEMBERED, prefix = 'tc.invitations', now = () => Math.floor(Date.now() / 1000) }: StoredInvitationOptions = {},
): InvitationBook {
  const store = recordStore<Meta, string>(storage, {
    prefix,
    capacity,
    perPage: INVITATION_PAGE_TAGS,
    keepSeconds: INVITATION_KEEP_SECONDS,
    now,
  });
  const toInvitation = (meta: Meta, tags: string[]): StoredInvitation => ({
    creator: meta.creator,
    id: meta.id,
    messageId: meta.messageId,
    receivedAt: meta.createdAt,
    tags,
    status: meta.status,
  });
  const toMeta = (i: StoredInvitation): Meta => ({
    creator: i.creator,
    id: i.id,
    messageId: i.messageId,
    createdAt: i.receivedAt,
    status: i.status,
  });
  const find = async (creator: DeviceId, id: GroupId) => {
    const found = await store.read(keyOf(creator, id));
    return found && toInvitation(found.meta, found.items);
  };
  return {
    add: (invitation) =>
      store.inTurn(async () => {
        if (await find(invitation.creator, invitation.id)) return false;
        await store.put(keyOf(invitation.creator, invitation.id), toMeta(invitation), invitation.tags);
        return true;
      }),
    get: (creator, id) => store.inTurn(() => find(creator, id)),
    list: () => store.inTurn(async () => (await store.list()).map(({ meta, items }) => toInvitation(meta, items))),
    move: (creator, id, from, to) =>
      store.inTurn(async () => {
        const invitation = await find(creator, id);
        if (!invitation || !from.includes(invitation.status)) return undefined;
        const moved = { ...invitation, status: to };
        await store.write(keyOf(creator, id), toMeta(moved), moved.tags);
        return moved;
      }),
    forget: (creator) =>
      store.inTurn(async () => {
        for (const key of await store.keys()) {
          const found = await store.read(key);
          if (found?.meta.creator === creator) await store.remove(key);
        }
      }),
  };
}

/** An InvitationBook forgotten with this object: the default, and for tests. */
export function memoryInvitationBook(keyOf: GroupKey, options: Omit<StoredInvitationOptions, 'prefix'> = {}): InvitationBook {
  return storedInvitationBook(memoryStorage(), keyOf, options);
}
