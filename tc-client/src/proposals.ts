// The groups this device has proposed (design/DECISIONS.md D28): for each, who was invited
// and what each answered. It is how the creator is told the truth about its own group — and
// when the group exists.
//
// An answer is not instant: an invitee may be offline for a day. So a proposal is
// *pending* until something settles it, and an answer is believed only for a proposal
// recorded here, from a person recorded as invited to it, once — like a read receipt is
// believed only for a message recorded as sent to that reader (D26). Ids, times and device
// ids only; never what anyone said. A group has no name of its own: each device makes it of
// the members' names (D28).
//
// All or nothing: a group is **created** when every invitee has joined, and **cannot be
// created** as soon as one cannot join, declines, cannot be asked, or stops being a
// contact. Either is final. Whichever it is, each invitee is then told (`told`).
//
// In a small key-value storage (record-store.ts): a proposal is a small value for its time
// and its ending, and pages of a few invitees each with what each said. Read afresh for each
// operation, so a `cli groups` and a `cli chat` side by side see each other's writes.
import { MESSAGE_TTL_SECONDS, type DeviceId, type GroupId } from 'tc-protocol';
import { recordStore } from './record-store';
import { memoryStorage } from './sent-book';
import type { KeyValueStorage } from './stored-book';

export interface Proposal {
  id: GroupId;
  /** epoch seconds, this device's clock */
  createdAt: number;
  /** everyone the group was proposed to: the list every invitation carried */
  invitees: DeviceId[];
  /** those of them who said they cannot join: they have not met everyone else */
  cannotJoin: DeviceId[];
  /** those of them whose person has seen the invitation: said by their device (D28) */
  seen: DeviceId[];
  /** those of them who joined */
  joined: DeviceId[];
  /** those of them who declined */
  declined: DeviceId[];
  /** those of them whose invitation never went: the backend refused it, or it was never tried */
  unsent: DeviceId[];
  /** those of them who were told how it ended, if it has: the backend took the message */
  told: DeviceId[];
  /** cannot be created: one cannot join, declined, could not be asked or is no longer a contact. Final. */
  failed: boolean;
  /** created: every invitee joined. Final. */
  created: boolean;
  /**
   * The group it became has been written to this device's group book (D29), once. After that the
   * book is the group's: leaving or deleting it must not be undone by the proposal, which stays
   * `created` for the day it is kept.
   */
  established?: true;
}

/**
 * Where a proposal stands. `created`: every invitee joined. `cannot_be_created`: one said
 * they cannot join, or declined, or could not be asked, or went — final. `expired`: a day
 * passed with neither; the invitations are gone from the backend. Otherwise `pending`.
 */
export type ProposalState = 'pending' | 'created' | 'cannot_be_created' | 'expired';

export function stateOf(proposal: Proposal, now: number): ProposalState {
  if (proposal.created) return 'created';
  if (proposal.failed) return 'cannot_be_created';
  return now >= proposal.createdAt + MESSAGE_TTL_SECONDS ? 'expired' : 'pending';
}

/** What an invitee's device can answer. */
export type Answer = 'cannot_join' | 'join' | 'decline';

export interface ProposalBook {
  /** Records a proposal, forgetting the oldest past the capacity, and any too old to matter. */
  put(proposal: Proposal): Promise<void>;
  /** Oldest first. */
  list(): Promise<Proposal[]>;
  /** One proposal, as it is now. */
  get(id: GroupId): Promise<Proposal | undefined>;
  /**
   * Records `from`'s answer to `id`. Returns the proposal as it is now — or undefined,
   * changing nothing, if there is no such proposal, `from` was not invited to it, it has
   * answered already, the group is created, or the proposal is expired. So nobody else can
   * settle it, and nothing counts twice.
   * - `join` adds to those who joined; the last one makes the group **created**. Ignored
   *   once the group cannot be created.
   * - `cannot_join` and `decline` make it **cannot be created**, and are recorded whoever
   *   else has said so: the creator learns who.
   */
  markAnswer(id: GroupId, from: DeviceId, answer: Answer): Promise<Proposal | undefined>;
  /** `markAnswer(id, from, 'cannot_join')`. */
  markCannotJoin(id: GroupId, from: DeviceId): Promise<Proposal | undefined>;
  /**
   * Records that `from`'s person has seen the invitation to `id`. Returns the proposal as it
   * is now — or undefined, changing nothing, if there is no such proposal, `from` was not
   * invited to it, or it was recorded already. What is believed — a receipt for a message
   * sent to that very person, once — is the SentBook's to decide (D26); this is what it
   * becomes for the group.
   */
  markSeen(id: GroupId, from: DeviceId): Promise<Proposal | undefined>;
  /**
   * The invitation to `deviceId` never went: the backend refused it, or a failure stopped it
   * before it was tried. The group cannot then be created — that person will never be asked.
   */
  markUnsent(id: GroupId, deviceId: DeviceId): Promise<void>;
  /** The group `id` became is in the group book now: it will not be made again (D29). */
  markEstablished(id: GroupId): Promise<void>;
  /** `deviceId` was told how `id` ended: the backend took the message. */
  markTold(id: GroupId, deviceId: DeviceId): Promise<void>;
  /**
   * A contact ended (D21): nothing kept of them in any proposal. A proposal not yet created
   * cannot be, now: it was made of them. One already created is left as it is.
   */
  forget(deviceId: DeviceId): Promise<void>;
}

/** How many proposals a device remembers: its head is one small value listing their ids. */
export const PROPOSALS_REMEMBERED = 40;
/**
 * How long a proposal is kept: an invitation may be delivered until it expires, a day after
 * it was sent, and the answer to it can then take a day to come back.
 */
export const PROPOSAL_KEEP_SECONDS = 2 * MESSAGE_TTL_SECONDS;
/** Invitees per page: a page stays under 2 kB, with their answers. */
export const PROPOSAL_PAGE_INVITEES = 8;

interface Meta {
  createdAt: number;
  failed?: true;
  created?: true;
  established?: true;
}
interface Entry {
  to: DeviceId;
  cannot?: true;
  seen?: true;
  joined?: true;
  declined?: true;
  unsent?: true;
  told?: true;
}

export interface StoredProposalOptions {
  capacity?: number;
  prefix?: string;
  /** epoch seconds */
  now?: () => number;
}

export function storedProposalBook(
  storage: KeyValueStorage,
  { capacity = PROPOSALS_REMEMBERED, prefix = 'tc.groups', now = () => Math.floor(Date.now() / 1000) }: StoredProposalOptions = {},
): ProposalBook {
  const store = recordStore<Meta, Entry>(storage, {
    prefix,
    capacity,
    perPage: PROPOSAL_PAGE_INVITEES,
    keepSeconds: PROPOSAL_KEEP_SECONDS,
    now,
  });

  const toProposal = (id: GroupId, meta: Meta, entries: Entry[]): Proposal => {
    const who = (flag: keyof Entry) => entries.filter((e) => e[flag]).map((e) => e.to);
    return {
      id,
      createdAt: meta.createdAt,
      invitees: entries.map((e) => e.to),
      cannotJoin: who('cannot'),
      seen: who('seen'),
      joined: who('joined'),
      declined: who('declined'),
      unsent: who('unsent'),
      told: who('told'),
      failed: meta.failed === true,
      created: meta.created === true,
      ...(meta.established && { established: true as const }),
    };
  };

  const toEntries = (proposal: Proposal): Entry[] =>
    proposal.invitees.map((to) => ({
      to,
      ...(proposal.cannotJoin.includes(to) && { cannot: true as const }),
      ...(proposal.seen.includes(to) && { seen: true as const }),
      ...(proposal.joined.includes(to) && { joined: true as const }),
      ...(proposal.declined.includes(to) && { declined: true as const }),
      ...(proposal.unsent.includes(to) && { unsent: true as const }),
      ...(proposal.told.includes(to) && { told: true as const }),
    }));
  const toMeta = (proposal: Proposal): Meta => ({
    createdAt: proposal.createdAt,
    ...(proposal.failed && { failed: true as const }),
    ...(proposal.created && { created: true as const }),
    ...(proposal.established && { established: true as const }),
  });
  const save = (proposal: Proposal) => store.write(proposal.id, toMeta(proposal), toEntries(proposal));

  const load = async (id: GroupId): Promise<Proposal | undefined> => {
    const found = await store.read(id);
    return found && toProposal(id, found.meta, found.items);
  };

  /** Changes a proposal that exists and returns it as it is now. */
  const change = (id: GroupId, edit: (proposal: Proposal) => Proposal | undefined) =>
    store.inTurn(async () => {
      const proposal = await load(id);
      const edited = proposal && edit(proposal);
      if (!edited) return undefined;
      await save(edited);
      return load(id); // as it is kept: each list in the order invitees were asked
    });

  const markAnswer: ProposalBook['markAnswer'] = (id, from, answer) =>
    change(id, (proposal) => {
      const answered = [...proposal.cannotJoin, ...proposal.joined, ...proposal.declined];
      if (!proposal.invitees.includes(from) || answered.includes(from) || proposal.created) return undefined;
      if (answer === 'join') {
        // Too late: it cannot be created, or it expired (the invitations are gone).
        if (proposal.failed || now() >= proposal.createdAt + MESSAGE_TTL_SECONDS) return undefined;
        const joined = [...proposal.joined, from];
        return { ...proposal, joined, created: joined.length === proposal.invitees.length };
      }
      return answer === 'cannot_join'
        ? { ...proposal, cannotJoin: [...proposal.cannotJoin, from], failed: true }
        : { ...proposal, declined: [...proposal.declined, from], failed: true };
    });

  return {
    put: (proposal) => store.inTurn(() => store.put(proposal.id, toMeta(proposal), toEntries(proposal))),
    get: (id) => store.inTurn(() => load(id)),
    list: () =>
      store.inTurn(async () => (await store.list()).map(({ key, meta, items }) => toProposal(key, meta, items))),
    markAnswer,
    markCannotJoin: (id, from) => markAnswer(id, from, 'cannot_join'),
    markSeen: (id, from) =>
      change(id, (proposal) =>
        !proposal.invitees.includes(from) || proposal.seen.includes(from) ? undefined : { ...proposal, seen: [...proposal.seen, from] },
      ),
    markUnsent: async (id, deviceId) => {
      await change(id, (proposal) =>
        !proposal.invitees.includes(deviceId) || proposal.unsent.includes(deviceId) || proposal.created
          ? undefined
          : { ...proposal, unsent: [...proposal.unsent, deviceId], failed: true },
      );
    },
    markEstablished: async (id) => {
      await change(id, (proposal) => (proposal.established ? undefined : { ...proposal, established: true }));
    },
    markTold: async (id, deviceId) => {
      await change(id, (proposal) =>
        !proposal.invitees.includes(deviceId) || proposal.told.includes(deviceId) ? undefined : { ...proposal, told: [...proposal.told, deviceId] },
      );
    },
    forget: (deviceId) =>
      store.inTurn(async () => {
        for (const key of await store.keys()) {
          const proposal = await load(key);
          if (!proposal?.invitees.includes(deviceId)) continue;
          const invitees = proposal.invitees.filter((d) => d !== deviceId);
          if (invitees.length === 0) {
            await store.remove(key);
            continue;
          }
          const without = (ids: DeviceId[]) => ids.filter((d) => d !== deviceId);
          await save({
            ...proposal,
            invitees,
            cannotJoin: without(proposal.cannotJoin),
            seen: without(proposal.seen),
            joined: without(proposal.joined),
            declined: without(proposal.declined),
            unsent: without(proposal.unsent),
            told: without(proposal.told),
            // made of them, so it cannot be created now — unless it was
            failed: proposal.created ? proposal.failed : true,
          });
        }
      }),
  };
}

/** A ProposalBook forgotten with this object: the default, and for tests. */
export function memoryProposalBook(options: Omit<StoredProposalOptions, 'prefix'> = {}): ProposalBook {
  return storedProposalBook(memoryStorage(), options);
}
