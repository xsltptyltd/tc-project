// The ids a client remembers, to show each message once — and only the most recent, so
// that a long-running app does not grow (D9, D15).
import { describe, expect, it } from 'vitest';
import { RecentIds, REMEMBERED_IDS } from '../src';

describe('the ids a client remembers', () => {
  it('are a thousand at most, in a client', () => {
    expect(REMEMBERED_IDS).toBe(1000);
  });

  it('remember each id added, once', () => {
    const ids = new RecentIds(3);
    ids.add('m1');
    ids.add('m1');
    expect(ids.has('m1')).toBe(true);
    expect(ids.has('m2')).toBe(false);
    expect(ids.size).toBe(1);
  });

  it('never grow past their capacity: one more forgets the oldest — so a message that old is shown again', () => {
    const ids = new RecentIds(REMEMBERED_IDS);
    const total = REMEMBERED_IDS + 5;
    for (let i = 0; i < total; i++) ids.add(`m${i}`);
    expect(ids.size).toBe(REMEMBERED_IDS);
    for (let i = 0; i < 5; i++) expect(ids.has(`m${i}`), `m${i}`).toBe(false);
    expect(ids.has('m5')).toBe(true);
    expect(ids.has(`m${total - 1}`)).toBe(true);
  });

  it('do not make an id newer when it comes again: age is from when it was first seen', () => {
    const ids = new RecentIds(2);
    ids.add('a');
    ids.add('b');
    ids.add('a'); // again: still the oldest
    ids.add('c');
    expect(ids.has('a')).toBe(false);
    expect(ids.has('b')).toBe(true);
    expect(ids.has('c')).toBe(true);
  });

  it('refuse a capacity that is not a whole number, 1 or more', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => new RecentIds(bad)).toThrow(RangeError);
  });
});
