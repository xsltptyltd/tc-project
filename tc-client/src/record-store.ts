// A few records, each a small value and a list of small items, in a small key-value storage
// (design/DECISIONS.md D28) — what the books of groups are made on: the proposals a device
// made, the invitations it holds, the groups it is in.
//
// Secure storage holds values of about 2 kB. A record is one small value for what is its
// own (its meta), and its list — invitees, tags, members — in pages of a few items each, so
// none grows with the group. The pages are written first, and the meta last: it is what
// makes the record exist, so a write cut short leaves the old record whole. One small value,
// the head, lists the keys, oldest first; past the capacity, and past `keepSeconds`, the
// oldest are forgotten with all their pages.
//
// Read afresh for each operation, never cached: a `cli groups` and a `cli chat` side by side,
// two processes on one profile, see each other's writes. One operation at a time in one
// process, in the order asked.
import type { KeyValueStorage } from './stored-book';

export interface RecordStoreOptions {
  /** keys are `${prefix}.head`, `${prefix}.${key}` and `${prefix}.${key}.${page}` */
  prefix: string;
  /** how many records are kept: the oldest go first */
  capacity: number;
  /** items per page: a page stays under 2 kB */
  perPage: number;
  /** a record older than this, by its meta's `createdAt`, is forgotten; never, if absent */
  keepSeconds?: number;
  /** epoch seconds */
  now?: () => number;
}

export interface Stored<M, I> {
  key: string;
  meta: M;
  items: I[];
}

export function recordStore<M extends { createdAt: number }, I>(
  storage: KeyValueStorage,
  { prefix, capacity, perPage, keepSeconds, now = () => Math.floor(Date.now() / 1000) }: RecordStoreOptions,
) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity: a whole number, 1 or more');
  const headKey = `${prefix}.head`;
  const metaKey = (key: string) => `${prefix}.${key}`;
  const pageKey = (key: string, page: number) => `${prefix}.${key}.${page}`;

  let queue: Promise<unknown> = Promise.resolve();
  /** One operation at a time, in the order asked. */
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const result = queue.then(step);
    queue = result.catch(() => {});
    return result;
  };

  const readKeys = async (): Promise<string[]> => JSON.parse((await storage.get(headKey)) ?? '[]') as string[];
  const writeKeys = (keys: string[]) => storage.set(headKey, JSON.stringify(keys));

  async function pagesOf(key: string): Promise<{ meta: M; pages: number } | undefined> {
    const stored = await storage.get(metaKey(key));
    if (stored === null) return undefined;
    const { pages, ...meta } = JSON.parse(stored) as M & { pages: number };
    return { meta: meta as unknown as M, pages };
  }

  /** The record, or undefined. */
  async function read(key: string): Promise<Stored<M, I> | undefined> {
    const found = await pagesOf(key);
    if (!found) return undefined;
    const items: I[] = [];
    for (let page = 0; page < found.pages; page++) {
      const value = await storage.get(pageKey(key, page));
      if (value !== null) items.push(...(JSON.parse(value) as I[]));
    }
    return { key, meta: found.meta, items };
  }

  /** Writes the record — its pages first, then the small value that points at them. */
  async function write(key: string, meta: M, items: I[]): Promise<void> {
    const old = await pagesOf(key);
    const pages = Math.ceil(items.length / perPage);
    for (let page = 0; page < pages; page++) {
      await storage.set(pageKey(key, page), JSON.stringify(items.slice(page * perPage, (page + 1) * perPage)));
    }
    await storage.set(metaKey(key), JSON.stringify({ ...meta, pages }));
    for (let page = pages; page < (old?.pages ?? 0); page++) await storage.delete(pageKey(key, page));
  }

  /** Forgets the record entirely: its meta, its pages, its place in the head. */
  async function erase(key: string): Promise<void> {
    const old = await pagesOf(key);
    await storage.delete(metaKey(key));
    for (let page = 0; page < (old?.pages ?? 0); page++) await storage.delete(pageKey(key, page));
  }

  /** Drops `key` from the head, and erases it. */
  async function remove(key: string): Promise<void> {
    await erase(key);
    await writeKeys((await readKeys()).filter((other) => other !== key));
  }

  /** Forgets what is too old, and the oldest past the capacity; the keys that remain. */
  async function prune(keys: string[]): Promise<string[]> {
    const kept: string[] = [];
    for (const key of keys) {
      const found = await pagesOf(key);
      const old = found && keepSeconds !== undefined && found.meta.createdAt + keepSeconds <= now();
      if (!found || old) await erase(key);
      else kept.push(key);
    }
    for (const key of kept.splice(0, Math.max(0, kept.length - capacity))) await erase(key);
    return kept;
  }

  /** Writes the record and makes it the newest, forgetting what has to go. */
  async function put(key: string, meta: M, items: I[]): Promise<void> {
    await write(key, meta, items);
    const keys = (await readKeys()).filter((other) => other !== key);
    await writeKeys(await prune([...keys, key]));
  }

  /** Every record still kept, oldest first. */
  async function list(): Promise<Array<Stored<M, I>>> {
    const keys = await readKeys();
    const kept = await prune(keys);
    if (kept.length !== keys.length) await writeKeys(kept);
    const records: Array<Stored<M, I>> = [];
    for (const key of kept) {
      const record = await read(key);
      if (record) records.push(record);
    }
    return records;
  }

  return { inTurn, read, write, put, remove, list, keys: readKeys };
}
