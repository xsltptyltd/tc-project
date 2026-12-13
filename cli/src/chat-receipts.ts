// The receipts of `cli chat` (design/DECISIONS.md D26), both ways — here rather than in
// main.ts, so that what the chat sends and prints can be tested without a terminal.
//
// Sending: a receipt says a message was seen, or a file downloaded. When, is the
// person's to say, as on the phone, where a message is seen once it is on screen:
//   - by default, when they type `> seen` — everything printed and saved since, at once,
//     over the websocket, like `> delete`. Whatever was never said to be seen, is not;
//   - with `--with-receipt`, by itself: a message printed is read, a file saved is
//     downloaded, each said in batches, as they come.
// A group invitation printed (D28) is the third thing that can be seen: `> seen` says it to
// its creator — or, with `--with-receipt`, it is said as it is printed.
// Printing: what the other side said of what this person sent — read, or downloaded —
// naming what this chat sent, or when it was sent for anything older.
import { RecentMap, REMEMBERED_IDS, type TcClient } from 'tc-client';
import type { DeviceId } from 'tc-protocol';
import { downloadedLines, readLines, type Sent } from './commands';
import { ReadBatch } from './read-batch';

type Client = Pick<TcClient, 'onRead' | 'onDownloaded' | 'markRead' | 'markDownloaded' | 'markInvitationSeen'>;

export interface ChatReceiptsOptions {
  /** `--with-receipt`: say what was printed and saved by itself, without `> seen`. */
  automatic?: boolean;
  now?: () => Date;
}

/** By sender: the ids of messages not yet said to be seen, in the order they came. */
type Pending = Map<DeviceId, string[]>;

export class ChatReceipts {
  // What this chat sent, by message id, to say which line a receipt is about.
  private readonly mine = new RecentMap<Sent>(REMEMBERED_IDS);
  private readonly reads: ReadBatch;
  private readonly downloads: ReadBatch;
  private readonly invitations: ReadBatch;
  private readonly automatic: boolean;
  private readonly now: () => Date;
  // Without --with-receipt: what was printed, and saved, and not yet said to be seen.
  private readonly unseen: Pending = new Map();
  private readonly unsaid: Pending = new Map();
  private readonly unseenInvitations: Pending = new Map();

  /** Register before connecting: receipts waiting on the server come with the fetch. */
  constructor(
    private readonly client: Client,
    private readonly print: (line: string) => void,
    { automatic = false, now = () => new Date() }: ChatReceiptsOptions = {},
  ) {
    this.automatic = automatic;
    this.now = now;
    // Failures say nothing: a receipt not sent is one the other side does not get — to
    // someone no longer a contact, say, which is not news to print (D21).
    this.reads = new ReadBatch((from, ids) => client.markRead(from, ids));
    this.downloads = new ReadBatch((from, ids) => client.markDownloaded(from, ids));
    this.invitations = new ReadBatch((from, ids) => client.markInvitationSeen(from, ids));
    client.onRead((receipt) => {
      const messages = receipt.messages.map(({ id, sentAt }) => ({ sent: this.mine.get(id), sentAt }));
      for (const line of readLines({ name: receipt.name, messages }, this.now())) this.print(line);
    });
    client.onDownloaded((receipt) => {
      const files = receipt.files.map(({ id, sentAt }) => ({ sent: this.mine.get(id), sentAt }));
      for (const line of downloadedLines({ name: receipt.name, files }, this.now())) this.print(line);
    });
  }

  /** This chat sent `what` as message `messageId`. */
  sent(messageId: string, what: Sent): void {
    this.mine.set(messageId, what);
  }

  /** Message `id` from `from` was printed: read now with --with-receipt, or at `> seen`. */
  printed(message: { from: DeviceId; id: string }): void {
    if (this.automatic) this.reads.add(message.from, message.id);
    else add(this.unseen, message);
  }

  /** The file that message `id` from `from` carried was saved: said now, or at `> seen`. */
  saved(message: { from: DeviceId; id: string }): void {
    if (this.automatic) this.downloads.add(message.from, message.id);
    else add(this.unsaid, message);
  }

  /** A group invitation, message `id` from its creator `from`, was printed: seen now, or at `> seen`. */
  invitationPrinted(invitation: { from: DeviceId; id: string }): void {
    if (this.automatic) this.invitations.add(invitation.from, invitation.id);
    else add(this.unseenInvitations, invitation);
  }

  /**
   * `> seen`: tells each sender, now, that what was printed was read and what was saved
   * was downloaded, and each creator that its invitation was seen — everything since the
   * last time, once. Resolves how many of each were said; a receipt that could not go — to
   * someone no longer a contact — is not counted.
   */
  async seen(): Promise<{ messages: number; files: number; invitations: number }> {
    const messages = await this.say(this.unseen, (from, ids) => this.client.markRead(from, ids));
    const files = await this.say(this.unsaid, (from, ids) => this.client.markDownloaded(from, ids));
    const invitations = await this.say(this.unseenInvitations, (from, ids) => this.client.markInvitationSeen(from, ids));
    return { messages, files, invitations };
  }

  /**
   * Before leaving: with --with-receipt, sends what is waiting to go, and resolves once it
   * is answered. Without it, what was never said to be seen stays unsaid.
   */
  async flush(): Promise<void> {
    await Promise.all([this.reads.flush(), this.downloads.flush(), this.invitations.flush()]);
  }

  private async say(pending: Pending, mark: (from: DeviceId, ids: string[]) => Promise<void>): Promise<number> {
    const taken = [...pending];
    pending.clear();
    let said = 0;
    for (const [from, ids] of taken) {
      try {
        await mark(from, ids);
        said += ids.length;
      } catch {
        // not a contact any more, or not connected: nothing went, and nothing is printed
      }
    }
    return said;
  }
}

function add(pending: Pending, { from, id }: { from: DeviceId; id: string }): void {
  const ids = pending.get(from) ?? [];
  if (!ids.includes(id)) pending.set(from, [...ids, id]);
}
