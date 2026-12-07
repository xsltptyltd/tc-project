// What a line typed in `cli chat` means, and what it prints when one of yours is read.
import { describeReadEarlier } from 'tc-client';

/** Typed on its own, takes back everything not yet delivered to the person in this chat. */
export const DELETE_COMMAND = '> delete';
/** Followed by a path, sends that file to the person in this chat, encrypted (D23, D24). */
export const FILE_COMMAND = '> file';
/**
 * Typed on its own, tells the senders of what this chat printed that it was seen, and of
 * the files it saved that they were downloaded: the receipts, sent now (D26). Not needed
 * with `--with-receipt`, which sends them as things are printed and saved.
 */
export const SEEN_COMMAND = '> seen';

export type Line =
  | { kind: 'skip' }
  | { kind: 'delete' }
  | { kind: 'seen' }
  | { kind: 'file'; path: string }
  | { kind: 'send'; text: string };

export function parseLine(line: string): Line {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'skip' };
  if (trimmed === DELETE_COMMAND) return { kind: 'delete' };
  if (trimmed === SEEN_COMMAND) return { kind: 'seen' };
  if (trimmed.startsWith(`${FILE_COMMAND} `)) {
    const path = trimmed.slice(FILE_COMMAND.length).trim();
    if (path) return { kind: 'file', path };
  }
  return { kind: 'send', text: line };
}

/** How much of a message a read line quotes: enough to tell which it was. */
export const READ_EXCERPT_LENGTH = 40;

/** Something sent from `cli chat`: the text typed, or a file. */
export type Sent = { text: string } | { file: string };

/**
 * What `cli chat` prints when someone has read what you sent (D26). Sent from this chat:
 * which line — the text, shortened, or the file's name — one line each. Sent earlier —
 * another chat, perhaps days ago, whose lines are gone: who read them, and when they
 * were sent, those sent within the same minute together.
 */
export function readLines(
  read: { name: string; messages: Array<{ sent?: Sent; sentAt: number }> },
  now = new Date(),
): string[] {
  const shorten = (what: string) => {
    const one = what.trim().replace(/\s+/g, ' ');
    return one.length > READ_EXCERPT_LENGTH ? `${one.slice(0, READ_EXCERPT_LENGTH - 1)}…` : one;
  };
  const here = read.messages.flatMap(({ sent }) =>
    !sent ? [] : ['file' in sent ? `> read: [file: ${shorten(sent.file)}]` : `> read: "${shorten(sent.text)}"`],
  );
  const earlier = read.messages.filter((m) => !m.sent).map((m) => m.sentAt);
  return [...here, ...describeReadEarlier(earlier, now).map((what) => `> read by ${read.name}: ${what}`)];
}

/**
 * What `cli chat` prints when someone has downloaded files you sent them (D26): who, and
 * which — by name if sent from this chat, by when it was sent otherwise. One receiver at a
 * time: a file sent to several says so once for each, as each has it.
 */
export function downloadedLines(
  got: { name: string; files: Array<{ sent?: Sent; sentAt: number }> },
  now = new Date(),
): string[] {
  const here = got.files.flatMap(({ sent }) =>
    !sent ? [] : [`> ${got.name} has ${'file' in sent ? `[file: ${sent.file}]` : 'your file'}`],
  );
  const earlier = got.files.filter((f) => !f.sent).map((f) => f.sentAt);
  return [...here, ...describeReadEarlier(earlier, now, 'file').map((what) => `> ${got.name} has ${what}`)];
}

/** What `> seen` prints: how many messages it said were read, and files downloaded. */
export function seenLine({ messages, files }: { messages: number; files: number }): string {
  if (messages === 0 && files === 0) return '> seen: nothing new to tell them';
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const parts = [
    ...(messages > 0 ? [`${count(messages, 'message')} read`] : []),
    ...(files > 0 ? [`${count(files, 'file')} downloaded`] : []),
  ];
  return `> seen: told them ${parts.join(', and ')}`;
}

/** How `cli chat` prints a message it received: who, the file if there is one, the text. */
export function incomingLine(message: { name: string; text: string; file?: { name?: string; size: number } }): string {
  if (!message.file) return `< ${message.name}  ${message.text}`;
  const about = `${message.file.name ?? 'a file'}, ${message.file.size} bytes`;
  return `< ${message.name}  [file: ${about}]${message.text ? `  ${message.text}` : ''}`;
}

/** How `cli chat` prints a file it received and kept, at `path`. */
export function savedLine(path: string): string {
  return `  saved ${path}: verified, and gone from the server for you`;
}

/** What `cli chat` prints for `> delete`: nothing more can be said (D14, D17). */
export const DELETED_LINE = '> deleted the messages they had not received yet (what you read of theirs, they still learn)';
