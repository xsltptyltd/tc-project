// When a message was sent, as a person would say it — for a read receipt that comes back
// days later, when the message itself is long gone from the screen (D26). Local time.
// Written by hand rather than with Intl, which React Native does not fully have.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const twoDigits = (n: number) => String(n).padStart(2, '0');

/** Whole days from the calendar day of `a` to that of `b`, in local time. */
function daysBetween(a: Date, b: Date): number {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((day(b) - day(a)) / 86_400_000);
}

/**
 * Messages read — or files downloaded — sent before what is on screen, so known only by
 * when they were sent, grouped by how that is said: "your message sent today at 14:02",
 * "your 2 files sent on 3 Dec at 09:10". In the order first sent.
 */
export function describeReadEarlier(sentAts: number[], now: Date = new Date(), what: 'message' | 'file' = 'message'): string[] {
  const counts = new Map<string, number>();
  for (const sentAt of [...sentAts].sort((a, b) => a - b)) {
    const when = describeSentAt(sentAt, now);
    counts.set(when, (counts.get(when) ?? 0) + 1);
  }
  return [...counts].map(([when, count]) => `your ${count === 1 ? what : `${count} ${what}s`} sent ${when}`);
}

/**
 * `sentAt` (epoch seconds) as "today at 14:02", "yesterday at 09:05", "on 3 Dec at
 * 14:02", or, another year, "on 3 Dec 2025 at 14:02".
 */
export function describeSentAt(sentAt: number, now: Date = new Date()): string {
  const sent = new Date(sentAt * 1000);
  const time = `${twoDigits(sent.getHours())}:${twoDigits(sent.getMinutes())}`;
  const days = daysBetween(sent, now);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  const year = sent.getFullYear() === now.getFullYear() ? '' : ` ${sent.getFullYear()}`;
  return `on ${sent.getDate()} ${MONTHS[sent.getMonth()]}${year} at ${time}`;
}
