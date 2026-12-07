// The ids of the most recent messages a client has shown, to show each message once: a
// message can arrive twice — live, and in the answer to `fetch` (D15) — or come back on a
// later connection when its acknowledgement was lost (D9). Only the most recent are kept,
// so this does not grow for as long as the app runs.

/**
 * A set of at most `capacity` ids: adding one more forgets the one added longest ago.
 * Adding an id already there does not make it newer.
 */
export class RecentIds {
  // A Set keeps insertion order, so the first one is the oldest.
  private readonly ids = new Set<string>();

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity: a whole number, 1 or more');
  }

  get size(): number {
    return this.ids.size;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > this.capacity) this.ids.delete(this.ids.values().next().value!);
  }
}

/**
 * A map of at most `capacity` entries: setting one more forgets the one set longest ago.
 * Setting a key already there replaces its value without making it newer. For what a
 * client remembers about recent messages — who each was sent to, or came from — to
 * match read receipts against (D26).
 */
export class RecentMap<V> {
  // A Map keeps insertion order, so the first one is the oldest.
  private readonly entries = new Map<string, V>();

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity: a whole number, 1 or more');
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): V | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: V): void {
    this.entries.set(key, value);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Whether it was there. */
  delete(key: string): boolean {
    return this.entries.delete(key);
  }
}
