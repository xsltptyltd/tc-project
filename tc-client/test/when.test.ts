// When a message was sent, said for a read receipt that comes days later (D26). Built
// from local dates, so the tests hold in any time zone.
import { describe, expect, it } from 'vitest';
import { describeReadEarlier, describeSentAt } from '../src';

const at = (year: number, month: number, day: number, hours: number, minutes: number) =>
  Math.floor(new Date(year, month - 1, day, hours, minutes).getTime() / 1000);
const now = new Date(2026, 11, 5, 10, 30); // 5 Dec 2026, 10:30

describe('when a message was sent', () => {
  it('is today, with the time', () => {
    expect(describeSentAt(at(2026, 12, 5, 9, 5), now)).toBe('today at 09:05');
    expect(describeSentAt(at(2026, 12, 5, 0, 0), now)).toBe('today at 00:00');
  });

  it('is yesterday — by the calendar, not 24 hours', () => {
    expect(describeSentAt(at(2026, 12, 4, 23, 59), now)).toBe('yesterday at 23:59');
    expect(describeSentAt(at(2026, 12, 4, 0, 1), now)).toBe('yesterday at 00:01');
  });

  it('is a day and a month, earlier', () => {
    expect(describeSentAt(at(2026, 12, 3, 14, 2), now)).toBe('on 3 Dec at 14:02');
    expect(describeSentAt(at(2026, 1, 31, 8, 0), now)).toBe('on 31 Jan at 08:00');
  });

  it('has the year when it was another year', () => {
    expect(describeSentAt(at(2025, 12, 31, 22, 15), new Date(2026, 0, 2, 9, 0))).toBe('on 31 Dec 2025 at 22:15');
  });

  it('says yesterday across a year', () => {
    expect(describeSentAt(at(2025, 12, 31, 22, 15), new Date(2026, 0, 1, 9, 0))).toBe('yesterday at 22:15');
  });
});

describe('messages read, known only by when they were sent', () => {
  it('are counted by how that is said, oldest first', () => {
    const sentAts = [at(2026, 12, 5, 9, 10), at(2026, 12, 3, 14, 2), at(2026, 12, 5, 9, 10) + 59];
    expect(describeReadEarlier(sentAts, now)).toEqual([
      'your message sent on 3 Dec at 14:02',
      'your 2 messages sent today at 09:10',
    ]);
  });

  it('are counted as files, for files downloaded', () => {
    const sentAts = [at(2026, 12, 5, 9, 10), at(2026, 12, 5, 9, 10) + 5, at(2026, 12, 4, 8, 0)];
    expect(describeReadEarlier(sentAts, now, 'file')).toEqual([
      'your file sent yesterday at 08:00',
      'your 2 files sent today at 09:10',
    ]);
  });

  it('are nothing when there are none', () => {
    expect(describeReadEarlier([], now)).toEqual([]);
  });
});
