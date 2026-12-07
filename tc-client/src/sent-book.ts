// What this device sent, and to whom (design/DECISIONS.md D26): for each message id, the
// contact it was sent to, and when — and the file it carried, if any. A receipt is
// believed only for an id recorded here as sent to the very contact the receipt comes
// from — and each kind only once: a message is read once, its file downloaded once; the
// record goes when everything it waited for has come. So nobody can mark read a message
// sent to someone else, or one never sent, or say they have a file that was not sent to
// them, or anything twice.
//
// Kept across restarts, because a receipt may come days later. Only the id, the receiver
// and the time: never what the message said, which exists only in memory (D9). The most
// recent messages only: past its capacity, the oldest are forgotten, and a receipt for
// one of them is ignored like any other unknown id.
//
// In a small key-value storage — the phone's secure storage, the CLI's file, a Map in
// tests — whose values are small (about 2 kB on the phone) and slow to write. So the
// records are a ring of pages of a few records each: sending one writes one page and a
// counter, whatever the capacity.
import type { DeviceId } from 'tc-protocol';
import type { KeyValueStorage } from './stored-book';

export interface SentRecord {
  /** as the backend gave it, in its answer to `send` */
  id: string;
  to: DeviceId;
  /** epoch seconds, this device's clock */
  sentAt: number;
  /** the file the message carried (D24) — its id only, a random one */
  fileId?: string;
}

/** What a receipt says of a message: that it was read, or that its file was downloaded. */
export type ReceiptKind = 'read' | 'downloaded';

export interface SentBook {
  /** Records a message sent. Past the capacity, the oldest records are forgotten. */
  put(record: SentRecord): Promise<void>;
  /**
   * Takes and returns the records, among `ids`, of messages sent to `to` for which a
   * receipt of this kind is still awaited — in the order of `ids`. A message is awaited
   * read once; one that carried a file, downloaded once as well. Every other record stays
   * as it was, whoever asks.
   */
  take(to: DeviceId, ids: string[], kind?: ReceiptKind): Promise<SentRecord[]>;
  /** Forgets every message sent to `to`: what happens when a contact ends (D21). */
  forget(to: DeviceId): Promise<void>;
}

/** Records per page: one page stays under 2 kB at the longest ids, with a file's. */
export const SENT_PAGE_RECORDS = 8;
/** How many messages a client remembers sending, by default. */
export const SENT_REMEMBERED = 1000;

interface Head {
  /** how many records were ever put: the next one's place in the ring */
  next: number;
}

/** As stored: which receipts have come already. */
interface Stored extends SentRecord {
  read?: true;
  downloaded?: true;
}
type Page = Array<Stored | null>;

/** Whether a receipt of this kind is still awaited for this record. */
const awaits = (record: Stored, kind: ReceiptKind) =>
  kind === 'read' ? !record.read : record.fileId !== undefined && !record.downloaded;

/**
 * A SentBook in `storage`, under keys starting with `prefix`. Holds between `capacity`
 * minus one page and `capacity` records, rounded up to whole pages.
 *
 * `shared`: other processes write the same storage — the CLI's file, written by a chat
 * and a `send-file` run beside it. Then it is read afresh for each operation: one that
 * kept what it read first would not know of messages sent since by the other process,
 * ignoring their receipts, and would write its next record where the other's went.
 */
export function storedSentBook(
  storage: KeyValueStorage,
  { capacity = SENT_REMEMBERED, prefix = 'tc.sent', shared = false }: { capacity?: number; prefix?: string; shared?: boolean } = {},
): SentBook {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity: a whole number, 1 or more');
  const pageCount = Math.ceil(capacity / SENT_PAGE_RECORDS);
  const ring = pageCount * SENT_PAGE_RECORDS;
  const headKey = `${prefix}.head`;
  const pageKey = (page: number) => `${prefix}.page.${page}`;

  let head: Head | undefined;
  let pages: Page[] = [];
  // One read or write at a time, in the order asked: a receipt handled after a send
  // finds that send's record.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const result = queue.then(() => {
      if (shared) head = undefined; // read again: another process may have written since
      return step();
    });
    queue = result.catch(() => {});
    return result;
  };

  async function load(): Promise<Head> {
    if (head) return head;
    const stored = await storage.get(headKey);
    const loaded: Head = stored ? (JSON.parse(stored) as Head) : { next: 0 };
    const read: Page[] = [];
    for (let page = 0; page < pageCount; page++) {
      const value = await storage.get(pageKey(page));
      read.push(value ? (JSON.parse(value) as Page) : []);
    }
    pages = read;
    head = loaded;
    return head;
  }

  /**
   * Updates the records that `matches` — `change` returns what stays, or null for nothing
   * — writing back only the pages that changed. Returns the records matched, as they were.
   */
  async function update(matches: (record: Stored) => boolean, change: (record: Stored) => Stored | null): Promise<Stored[]> {
    await load();
    const matched: Stored[] = [];
    for (const [at, page] of pages.entries()) {
      let changed = false;
      for (const [slot, record] of page.entries()) {
        if (record && matches(record)) {
          matched.push(record);
          page[slot] = change(record);
          changed = true;
        }
      }
      if (changed) await storage.set(pageKey(at), JSON.stringify(page));
    }
    return matched;
  }

  return {
    put: (record) =>
      inTurn(async () => {
        const current = await load();
        const place = current.next % ring;
        const at = Math.floor(place / SENT_PAGE_RECORDS);
        const slot = place % SENT_PAGE_RECORDS;
        // A page begins again from its first slot: what it held is the oldest there is.
        const page: Page = slot === 0 ? [] : pages[at]!;
        page[slot] = {
          id: record.id,
          to: record.to,
          sentAt: record.sentAt,
          ...(record.fileId !== undefined && { fileId: record.fileId }),
        };
        pages[at] = page;
        await storage.set(pageKey(at), JSON.stringify(page));
        // Cut short before this, and the next record takes the same place: nothing is lost
        // but the one being written.
        head = { next: current.next + 1 };
        await storage.set(headKey, JSON.stringify(head));
      }),
    take: (to, ids, kind = 'read') =>
      inTurn(async () => {
        const wanted = new Set(ids);
        const taken = await update(
          (record) => record.to === to && wanted.has(record.id) && awaits(record, kind),
          (record) => {
            const after: Stored = { ...record, [kind]: true };
            // Kept only while something is still awaited: the file, after the reading.
            return awaits(after, 'read') || awaits(after, 'downloaded') ? after : null;
          },
        );
        const order = new Map(ids.map((id, at) => [id, at]));
        return taken
          .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
          .map(({ id, to: receiver, sentAt, fileId }) => ({ id, to: receiver, sentAt, ...(fileId !== undefined && { fileId }) }));
      }),
    forget: (to) =>
      inTurn(async () => {
        await update(
          (record) => record.to === to,
          () => null,
        );
      }),
  };
}

/** A Map, as a KeyValueStorage: for a SentBook kept in memory only. */
export function memoryStorage(): KeyValueStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => void values.set(key, value),
    delete: async (key) => void values.delete(key),
  };
}

/** A SentBook forgotten with this object: the default, and for tests. */
export function memorySentBook(capacity = SENT_REMEMBERED): SentBook {
  return storedSentBook(memoryStorage(), { capacity });
}
