// The receipts simulation, run for real: five profiles in a temporary directory, chatting
// through a local server — with its store in memory, and with the DynamoDB store the
// Lambdas use, talking to the stand-in client. Every message checked: shown, exactly one
// read receipt; not shown, none; a file had, exactly one file receipt per receiver.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init } from 'tc-crypto';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { DynamoStore } from '../../ws-backend/lambdas/src/adapters/dynamodb-store';
import type { ContactStore, Store } from '../../ws-backend/lambdas/src/core/ports';
import { FakeDynamoDB } from '../../ws-backend/lambdas/test/fake-dynamodb';
import { Profiles } from '../src/profile';
import { check, expected, simulateReceipts, type Entry, type ReceiptsResult } from '../src/simulate-receipts';

const backends: Array<[string, () => (Store & ContactStore) | undefined]> = [
  ['in memory', () => undefined],
  ['on DynamoDB (stand-in client)', () => new DynamoStore('table', new FakeDynamoDB(25))],
];

describe.each(backends)('npm run simulate-receipts, with the server %s', (_name, store) => {
  let server: LocalServer<Store & ContactStore>;
  let dir: string;
  let result: ReceiptsResult;
  const lines: string[] = [];
  const entry = (what: string, to?: string) => result.entries.find((e) => e.what === what && (!to || e.to === to))!;
  /** The lines of one scene, from its heading to the next. */
  const scene = (n: number) => {
    const start = lines.findIndex((l) => l.startsWith(`\n— ${n}.`));
    const end = lines.findIndex((l, i) => i > start && l.startsWith('\n— '));
    return lines.slice(start, end);
  };

  beforeAll(async () => {
    await init();
    dir = mkdtempSync(join(tmpdir(), 'tc-simulation-'));
    server = await startLocalServer(0, '127.0.0.1', { store: store(), filesRoot: join(dir, 'files') });
    result = await simulateReceipts({ url: server.url, profiles: new Profiles(join(dir, '.tc')), log: (line) => lines.push(line) });
  }, 120_000);

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds nothing wrong: every message had exactly the receipts it should', () => {
    expect(result.problems).toEqual([]);
    for (const e of result.entries) expect({ n: e.n, reads: e.reads, downloads: e.downloads }).toEqual({ n: e.n, ...expected(e) });
    expect(lines).toContain('every receipt is as it must be');
  });

  it('plays every scene, in order', () => {
    const headings = lines.filter((l) => /^\n— \d+\./.test(l)).map((l) => Number(l.match(/\d+/)![0]));
    expect(headings).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it('gives one read receipt to each message shown — by "> seen", or --with-receipt — whoever was offline meanwhile', () => {
    for (const what of ['"hi uma"', '"lunch today?"', '"call me back"', '"are you there?"', '"see you at 8"', '"the keys are under the mat"', '"ping"', '"pong"']) {
      expect({ what, shown: entry(what).shown, reads: entry(what).reads }).toEqual({ what, shown: true, reads: 1 });
    }
    expect([entry('"from tara"').reads, entry('"from uma"').reads]).toEqual([1, 1]); // one "> seen", two senders
  });

  it('gives none to a message never shown: printed then the chat closed, or taken back before it came', () => {
    expect(entry('"did you get my letter?"')).toMatchObject({ printed: true, shown: false, reads: 0 });
    expect(entry('"oops, wrong person"')).toMatchObject({ takenBack: true, printed: false, shown: false, reads: 0 });
    expect(entry('[file: notes.txt]')).toMatchObject({ printed: true, shown: false, had: false, reads: 0, downloads: 0 });
  });

  it('gives a file sent to three one read and one file receipt per receiver, and the sender sees who has it one by one', () => {
    for (const to of ['uma', 'victor', 'xavier']) {
      expect({ to, ...pick(entry('[file: photo.jpg]', to)) }).toEqual({ to, shown: true, had: true, reads: 1, downloads: 1 });
    }
    const has = scene(10).filter((l) => l.includes('[tara] >') && / has your file/.test(l));
    expect(has.map((l) => l.match(/> (\w+) has/)![1])).toEqual(['VI', 'UM', 'XA']); // victor at once, uma at "> seen", xavier when back
  });

  it('recognises, after the sender closed and reopened, what her device recorded sending', () => {
    expect(scene(6).some((l) => /\[uma\] > read by WE: your message sent today at \d\d:\d\d/.test(l))).toBe(true);
  });

  it('cannot be taken back by "> delete" once said', () => {
    expect(scene(8).some((l) => l.includes('[victor] > deleted'))).toBe(true);
    expect(scene(8).some((l) => /\[wendy\] > read by VI/.test(l))).toBe(true);
  });

  it('answers no receipt with a receipt: two reading each other get one each', () => {
    const receiptLines = scene(12).filter((l) => /\] > read/.test(l));
    expect(receiptLines.sort()).toEqual(['  [tara] > read: "ping"', '  [victor] > read: "pong"']);
  });

  it('sends nothing either way once the contact is removed — and prints nothing', () => {
    for (const what of ['"the plan"', '[file: plan.pdf]']) {
      expect(entry(what)).toMatchObject({ shown: true, reads: 0, downloads: 0, cancelled: 'the contact ended before it was collected' });
    }
    expect(entry('"thanks!"')).toMatchObject({ printed: false, reads: 0 });
    const after = lines.slice(lines.findIndex((l) => l.includes('remove xavier')));
    expect(after.filter((l) => /\[(wendy|xavier)\] > (read|\w+ has)/.test(l))).toEqual([]);
  });

  it('prints a table of every message, each ok', () => {
    const rows = lines.filter((l) => /^ +\d+ {2}\w+ → \w+/.test(l));
    expect(rows).toHaveLength(result.entries.length);
    expect(rows.every((row) => / ok( \(|$)/.test(row))).toBe(true);
  });
});

const pick = ({ shown, had, reads, downloads }: Entry) => ({ shown, had, reads, downloads });

describe('the check of a run (simulate-receipts)', () => {
  const entry = (change: Partial<Entry> = {}): Entry => ({
    n: 1,
    from: 'tara',
    to: 'uma',
    id: 'm1',
    what: '"hi"',
    file: false,
    printed: true,
    shown: true,
    had: false,
    takenBack: false,
    reads: 1,
    downloads: 0,
    ...change,
  });

  it('passes a message shown with one read receipt, and one not shown with none', () => {
    expect(check([entry(), entry({ n: 2, shown: false, reads: 0 })], [])).toEqual([]);
  });

  it('finds a shown message with no receipt, or two', () => {
    expect(check([entry({ reads: 0 })], [])).toEqual(['#1 tara → uma "hi": 1 read receipt(s) expected, 0 came']);
    expect(check([entry({ reads: 2 })], [])).toEqual(['#1 tara → uma "hi": 1 read receipt(s) expected, 2 came']);
  });

  it('finds a receipt for a message never shown', () => {
    expect(check([entry({ shown: false, reads: 1 })], [])).toHaveLength(1);
  });

  it('finds a file had with no file receipt, or one never had with one', () => {
    expect(check([entry({ file: true, had: true, downloads: 0 })], [])).toEqual(['#1 tara → uma "hi": 1 file receipt(s) expected, 0 came']);
    expect(check([entry({ file: true, had: false, downloads: 1 })], [])).toHaveLength(1);
  });

  it('expects nothing once the contact ended, and finds anything that came', () => {
    expect(expected(entry({ cancelled: 'ended' }))).toEqual({ reads: 0, downloads: 0 });
    expect(check([entry({ cancelled: 'ended', reads: 0 })], [])).toEqual([]);
    expect(check([entry({ cancelled: 'ended', reads: 1 })], [])).toHaveLength(1);
  });

  it('finds a message taken back that arrived all the same, and any receipt for nothing sent', () => {
    expect(check([entry({ takenBack: true, printed: true, shown: false, reads: 0 })], [])).toEqual(['#1 tara → uma "hi": taken back, yet it arrived']);
    expect(check([], ['a read receipt from uma to tara for x, which was not theirs'])).toHaveLength(1);
  });
});
