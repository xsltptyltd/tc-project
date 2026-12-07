// The terminal's read receipts go in batches: one per sender for messages printed together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READ_BATCH_MS, ReadBatch } from '../src/read-batch';

describe('read receipts from the terminal, in batches (D26)', () => {
  let calls: Array<[string, string[]]>;
  const markRead = async (from: string, ids: string[]) => void calls.push([from, ids]);
  beforeEach(() => {
    calls = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('sends one receipt per sender for messages printed together, once they stop coming', async () => {
    const batch = new ReadBatch(markRead);
    batch.add('alice', 'm1');
    await vi.advanceTimersByTimeAsync(READ_BATCH_MS - 1);
    batch.add('bob', 'm2');
    batch.add('alice', 'm3');
    await vi.advanceTimersByTimeAsync(READ_BATCH_MS - 1);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([
      ['alice', ['m1', 'm3']],
      ['bob', ['m2']],
    ]);
  });

  it('sends the next ones in a receipt of their own', async () => {
    const batch = new ReadBatch(markRead);
    batch.add('alice', 'm1');
    await vi.advanceTimersByTimeAsync(READ_BATCH_MS);
    batch.add('alice', 'm2');
    await vi.advanceTimersByTimeAsync(READ_BATCH_MS);
    expect(calls).toEqual([
      ['alice', ['m1']],
      ['alice', ['m2']],
    ]);
  });

  it('sends what waits when the chat closes, and waits for the answers', async () => {
    let answered = false;
    const batch = new ReadBatch(async (from, ids) => {
      calls.push([from, ids]);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      answered = true;
    });
    batch.add('alice', 'm1');
    const flushed = batch.flush();
    expect(calls).toEqual([['alice', ['m1']]]);
    await vi.advanceTimersByTimeAsync(1000);
    await flushed;
    expect(answered).toBe(true);
    await vi.advanceTimersByTimeAsync(READ_BATCH_MS);
    expect(calls).toHaveLength(1); // the timer is gone: nothing sent twice
  });

  it('goes on after a receipt that could not be sent', async () => {
    const batch = new ReadBatch(async (from, ids) => {
      calls.push([from, ids]);
      throw new Error('not connected');
    });
    batch.add('alice', 'm1');
    await expect(batch.flush()).resolves.toBeUndefined();
    batch.add('alice', 'm2');
    await batch.flush();
    expect(calls).toEqual([
      ['alice', ['m1']],
      ['alice', ['m2']],
    ]);
  });
});
