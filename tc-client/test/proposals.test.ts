import { beforeAll, describe, expect, it } from 'vitest';
import { generateIdentity, init, newGroupId } from 'tc-crypto';
import { MESSAGE_TTL_SECONDS } from 'tc-protocol';
import {
  memoryProposalBook,
  memoryStorage,
  PROPOSAL_KEEP_SECONDS,
  PROPOSAL_PAGE_INVITEES,
  storedProposalBook,
  stateOf,
  type Proposal,
} from '../src';

beforeAll(() => init());

const NOW = 1_800_000_000;
const device = () => generateIdentity().deviceId;
const proposal = (invitees = [device(), device()], extra: Partial<Proposal> = {}): Proposal => ({
  id: newGroupId(),
  createdAt: NOW,
  invitees,
  cannotJoin: [],
  seen: [],
  joined: [],
  declined: [],
  unsent: [],
  told: [],
  failed: false,
  created: false,
  ...extra,
});

describe('stateOf', () => {
  it('is created once everyone joined, whatever the day', () => {
    const p = { ...proposal(), created: true };
    expect(stateOf(p, NOW)).toBe('created');
    expect(stateOf(p, NOW + 10 * MESSAGE_TTL_SECONDS)).toBe('created');
  });

  it('is pending for a day, then expired — unless one said they cannot join, which is final', () => {
    const p = proposal();
    expect(stateOf(p, NOW)).toBe('pending');
    expect(stateOf(p, NOW + MESSAGE_TTL_SECONDS - 1)).toBe('pending');
    expect(stateOf(p, NOW + MESSAGE_TTL_SECONDS)).toBe('expired');
    const failed = { ...p, failed: true };
    expect(stateOf(failed, NOW)).toBe('cannot_be_created');
    expect(stateOf(failed, NOW + 10 * MESSAGE_TTL_SECONDS)).toBe('cannot_be_created');
  });
});

describe('a proposal book', () => {
  it('keeps what it is given, oldest first, and says nothing of what it does not have', async () => {
    const book = memoryProposalBook({ now: () => NOW });
    const [a, b] = [proposal(), proposal()];
    await book.put(a);
    await book.put(b);

    expect(await book.list()).toEqual([a, b]);
    expect(await memoryProposalBook().list()).toEqual([]);
  });

  it('puts a proposal once: the same id again replaces it', async () => {
    const book = memoryProposalBook({ now: () => NOW });
    const a = proposal();
    await book.put(a);
    await book.put({ ...a, createdAt: NOW + 1 });

    expect(await book.list()).toEqual([{ ...a, createdAt: NOW + 1 }]);
  });

  describe('markCannotJoin', () => {
    it('settles it, for good, for one invited person', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      const settled = await book.markCannotJoin(p.id, bob);

      expect(settled).toEqual({ ...p, cannotJoin: [bob], failed: true });
      expect(await book.list()).toEqual([settled]);
    });

    it('is reported once per person, and each person adds to it', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      expect(await book.markCannotJoin(p.id, bob)).toBeDefined();
      expect(await book.markCannotJoin(p.id, bob)).toBeUndefined();
      expect((await book.markCannotJoin(p.id, carol))?.cannotJoin).toEqual([bob, carol]);
    });

    it('ignores a group never proposed, and someone who was not invited — changing nothing', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const p = proposal();
      await book.put(p);

      expect(await book.markCannotJoin(newGroupId(), p.invitees[0]!)).toBeUndefined();
      expect(await book.markCannotJoin(p.id, device())).toBeUndefined();
      expect(await book.list()).toEqual([p]);
    });
  });

  describe('markSeen', () => {
    it('records that an invitee\'s person saw the invitation — which settles nothing', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      const seen = await book.markSeen(p.id, bob);

      expect(seen).toEqual({ ...p, seen: [bob] });
      expect(stateOf(seen!, NOW)).toBe('pending');
      expect(await book.list()).toEqual([seen]);
    });

    it('once per person, each adding to it, and alongside "cannot join"', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      expect(await book.markSeen(p.id, bob)).toBeDefined();
      expect(await book.markSeen(p.id, bob)).toBeUndefined();
      await book.markCannotJoin(p.id, bob);
      expect((await book.markSeen(p.id, carol))?.seen).toEqual([bob, carol]);
      expect((await book.list())[0]).toMatchObject({ seen: [bob, carol], cannotJoin: [bob], failed: true });
    });

    it('ignores a group never proposed and someone not invited — changing nothing', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const p = proposal();
      await book.put(p);

      expect(await book.markSeen(newGroupId(), p.invitees[0]!)).toBeUndefined();
      expect(await book.markSeen(p.id, device())).toBeUndefined();
      expect(await book.list()).toEqual([p]);
    });

    it('is forgotten with the person, like the rest', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);
      await book.markSeen(p.id, bob);

      await book.forget(bob);

      expect(await book.list()).toEqual([{ ...p, invitees: [carol], seen: [], failed: true }]);
    });
  });

  describe('markAnswer: join', () => {
    it('records who joined; the last one makes the group created', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol, dave] = [device(), device(), device()];
      const p = proposal([bob, carol, dave]);
      await book.put(p);

      expect((await book.markAnswer(p.id, bob, 'join'))?.created).toBe(false);
      expect((await book.markAnswer(p.id, dave, 'join'))?.created).toBe(false);
      const created = await book.markAnswer(p.id, carol, 'join');

      expect(created).toMatchObject({ joined: [bob, carol, dave], created: true, failed: false }); // in the order they were asked
      expect(stateOf(created!, NOW)).toBe('created');
      expect(await book.list()).toEqual([created]);
    });

    it('once per person, in any of the three answers: the first counts', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      expect(await book.markAnswer(p.id, bob, 'join')).toBeDefined();
      expect(await book.markAnswer(p.id, bob, 'join')).toBeUndefined();
      expect(await book.markAnswer(p.id, bob, 'decline')).toBeUndefined();
      expect(await book.markAnswer(p.id, bob, 'cannot_join')).toBeUndefined();
      expect((await book.list())[0]).toMatchObject({ joined: [bob], declined: [], cannotJoin: [] });
    });

    it('is ignored from someone not invited, for a group never proposed — changing nothing', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const p = proposal();
      await book.put(p);

      expect(await book.markAnswer(newGroupId(), p.invitees[0]!, 'join')).toBeUndefined();
      expect(await book.markAnswer(p.id, device(), 'join')).toBeUndefined();
      expect(await book.list()).toEqual([p]);
    });

    it('is ignored once the group cannot be created, and once the day is over', async () => {
      let now = NOW;
      const book = memoryProposalBook({ now: () => now });
      const [bob, carol, dave] = [device(), device(), device()];
      const failed = proposal([bob, carol]);
      const late = proposal([bob, dave]);
      await book.put(failed);
      await book.put(late);
      await book.markAnswer(failed.id, bob, 'decline');

      expect(await book.markAnswer(failed.id, carol, 'join')).toBeUndefined();
      now = NOW + MESSAGE_TTL_SECONDS;
      expect(await book.markAnswer(late.id, bob, 'join')).toBeUndefined();
      expect((await book.list()).find((p) => p.id === late.id)?.joined).toEqual([]);
    });

    it('is ignored once the group is created: it cannot change its mind', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);
      await book.markAnswer(p.id, bob, 'join');
      await book.markAnswer(p.id, carol, 'join');

      expect(await book.markAnswer(p.id, carol, 'decline')).toBeUndefined();
      expect((await book.list())[0]).toMatchObject({ created: true, failed: false, declined: [] });
    });
  });

  describe('markAnswer: decline', () => {
    it('is a choice, recorded as one, and the group cannot be created', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      const declined = await book.markAnswer(p.id, bob, 'decline');

      expect(declined).toMatchObject({ declined: [bob], cannotJoin: [], failed: true });
      expect(stateOf(declined!, NOW)).toBe('cannot_be_created');
    });

    it('is recorded whoever has said so already: the creator learns who', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);
      await book.markAnswer(p.id, bob, 'cannot_join');

      expect((await book.markAnswer(p.id, carol, 'decline'))).toMatchObject({ cannotJoin: [bob], declined: [carol] });
    });
  });

  describe('markUnsent and markTold', () => {
    it('an invitation that never went: the group cannot be created', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      await book.markUnsent(p.id, carol);

      expect((await book.list())[0]).toMatchObject({ invitees: [bob, carol], unsent: [carol], failed: true });
    });

    it('who was told how it ended, once', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);

      await book.markTold(p.id, bob);
      await book.markTold(p.id, bob);
      await book.markTold(p.id, device()); // not invited: nothing

      expect((await book.list())[0]!.told).toEqual([bob]);
    });
  });

  describe('markEstablished (D29)', () => {
    it('says once that the group it became was written to the group book, and keeps it across reads', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const p = proposal([device(), device()], { created: true });
      await book.put(p);
      expect((await book.get(p.id))!.established).toBeUndefined();

      await book.markEstablished(p.id);
      await book.markEstablished(p.id);
      await book.markEstablished(newGroupId()); // no such proposal: nothing

      expect(await book.get(p.id)).toEqual({ ...p, established: true });
    });
  });

  describe('forget (a contact ended)', () => {
    it('takes the person out of every proposal, and a proposal with nobody left goes', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      const other = proposal([carol]);
      await book.put(p);
      await book.put(other);

      await book.forget(carol);
      // made of them: it cannot be created now
      expect(await book.list()).toEqual([{ ...p, invitees: [bob], failed: true }]);
      await book.forget(bob);
      expect(await book.list()).toEqual([]);
    });

    it('leaves a group that was created as it is, without them', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);
      await book.markAnswer(p.id, bob, 'join');
      await book.markAnswer(p.id, carol, 'join');

      await book.forget(carol);

      expect((await book.list())[0]).toMatchObject({ invitees: [bob], joined: [bob], created: true, failed: false });
    });

    it('keeps a proposal that failed while someone is still in it', async () => {
      const book = memoryProposalBook({ now: () => NOW });
      const [bob, carol] = [device(), device()];
      const p = proposal([bob, carol]);
      await book.put(p);
      await book.markCannotJoin(p.id, bob);

      await book.forget(bob);

      expect(await book.list()).toEqual([{ ...p, invitees: [carol], cannotJoin: [], failed: true }]); // a failure stays one
    });
  });

  describe('what it remembers', () => {
    it('the most recent ones, up to its capacity', async () => {
      const book = memoryProposalBook({ capacity: 3, now: () => NOW });
      const all = Array.from({ length: 5 }, () => proposal());
      for (const p of all) await book.put(p);

      expect((await book.list()).map((p) => p.id)).toEqual(all.slice(2).map((p) => p.id));
    });

    it('for two days: a day to invite, a day for the answer to come back', async () => {
      let now = NOW;
      const book = memoryProposalBook({ now: () => now });
      const p = proposal();
      await book.put(p);

      now = NOW + PROPOSAL_KEEP_SECONDS - 1;
      expect(await book.list()).toEqual([p]);
      now = NOW + PROPOSAL_KEEP_SECONDS;
      expect(await book.list()).toEqual([]);
    });

    it('nothing of a forgotten proposal is left in the storage', async () => {
      const storage = memoryStorage();
      let now = NOW;
      const book = storedProposalBook(storage, { now: () => now });
      await book.put(proposal(Array.from({ length: 20 }, device)));
      expect(storage.values.size).toBeGreaterThan(1);

      now = NOW + PROPOSAL_KEEP_SECONDS;
      await book.list();

      expect([...storage.values.keys()]).toEqual(['tc.groups.head']);
      expect(storage.values.get('tc.groups.head')).toBe('[]');
    });
  });

  describe('kept in a small storage', () => {
    it('in values a phone can hold, however many are invited', async () => {
      const storage = memoryStorage();
      const book = storedProposalBook(storage, { now: () => NOW });
      const invitees = Array.from({ length: 50 }, device);
      const p = proposal(invitees);
      await book.put(p);
      await book.markCannotJoin(p.id, invitees[49]!);
      // 50 invitees are 7 pages, not one big value
      expect([...storage.values.keys()].filter((k) => k.startsWith(`tc.groups.${p.id}.`))).toHaveLength(
        Math.ceil(50 / PROPOSAL_PAGE_INVITEES),
      );
      for (let i = 0; i < 39; i++) await book.put(proposal([device()]));

      // secure storage holds about 2 kB a value
      for (const value of storage.values.values()) expect(value.length).toBeLessThan(2000);
    });

    it('is the same from one book to another on the same storage, and after a restart', async () => {
      const storage = memoryStorage();
      const first = storedProposalBook(storage, { now: () => NOW });
      const invitees = Array.from({ length: 20 }, device);
      const p = proposal(invitees);
      await first.put(p);

      const second = storedProposalBook(storage, { now: () => NOW }); // the CLI's next run
      expect(await second.markCannotJoin(p.id, invitees[19]!)).toBeDefined();
      const expected = { ...p, cannotJoin: [invitees[19]!], failed: true };
      expect(await first.list()).toEqual([expected]); // first sees what second wrote
      expect(await storedProposalBook(storage, { now: () => NOW }).list()).toEqual([expected]);
    });
  });
});
