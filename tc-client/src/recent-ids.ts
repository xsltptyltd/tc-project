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
