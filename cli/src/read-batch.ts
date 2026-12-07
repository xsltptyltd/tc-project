// The terminal's read receipts (D26), in batches. Messages that come together — what was
// waiting, fetched on connecting — are printed together, so they are said to be read in
// one receipt per sender: one message on the server for the sender, not one each.

/** How long after the last message printed its receipt goes: a batch ends with a pause. */
export const READ_BATCH_MS = 100;

export class ReadBatch {
  private waiting = new Map<string, string[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending = new Set<Promise<void>>();

  /** @param markRead says `ids` from `from` were read; failures are the caller's to report. */
  constructor(
    private readonly markRead: (from: string, ids: string[]) => Promise<void>,
    private readonly delayMs = READ_BATCH_MS,
  ) {}

  /** Message `id` from `from` was printed: it goes in the next receipt to `from`. */
  add(from: string, id: string): void {
    this.waiting.set(from, [...(this.waiting.get(from) ?? []), id]);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.send(), this.delayMs);
  }

  /** Sends what waits now, and resolves once every receipt sent so far is answered. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    await this.send();
  }

  private async send(): Promise<void> {
    for (const [from, ids] of this.waiting) {
      const sent: Promise<void> = this.markRead(from, ids)
        .catch(() => {})
        .finally(() => this.sending.delete(sent));
      this.sending.add(sent);
    }
    this.waiting.clear();
    await Promise.allSettled([...this.sending]);
  }
}
