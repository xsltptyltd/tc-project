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

/**
 * What `> seen` prints: how many messages it said were read, files downloaded, and group
 * invitations seen (D28).
 */
export function seenLine({ messages, files, invitations = 0 }: { messages: number; files: number; invitations?: number }): string {
  if (messages === 0 && files === 0 && invitations === 0) return '> seen: nothing new to tell them';
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const parts = [
    ...(messages > 0 ? [`${count(messages, 'message')} read`] : []),
    ...(files > 0 ? [`${count(files, 'file')} downloaded`] : []),
    ...(invitations > 0 ? [`${count(invitations, 'group invitation')} seen`] : []),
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

/** "BB", "BB and CD", "BB, CD and EF". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Enough of a group's id to say which, on a command line: the command takes any unique start. */
export const shortId = (id: string): string => id.slice(0, 8);

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/**
 * How `cli chat` prints a group invitation (D28): who asks, which group — named by its
 * members, with `?` for each one this device has not met — and whether this device can
 * join, only if it has met everyone in it. When it cannot, it says how many it has not met,
 * and no more: it has nothing else of them. The creator is told, by this
 * device and at once, that it cannot join — not who it has not met — and it says so here.
 */
export function groupInviteLines(
  invitation: {
    creator: { name: string };
    name: string;
    groupId: string;
    strangers: number;
    listed: boolean;
    joinable: boolean;
  },
  /** whose chat: with it, the lines say how to answer */
  as?: string,
): string[] {
  const group = `the group "${invitation.name}"`;
  if (invitation.joinable) {
    const ref = shortId(invitation.groupId);
    return [
      `< ${invitation.creator.name}  invites you to ${group} — you know everyone in it`,
      ...(as ? [`  npm run cli -- join ${as} ${ref}      or      npm run cli -- decline ${as} ${ref}`] : []),
    ];
  }
  if (invitation.strangers > 0) {
    return [
      `< ${invitation.creator.name}  invites you to ${group} — you cannot join: you have not met ${people(invitation.strangers)} in it`,
      // Said by this device by itself (D28): the person is told, and of what exactly.
      ...(invitation.listed
        ? [`  ${invitation.creator.name} is told that you cannot join — and not why, or who you have not met`]
        : []),
    ];
  }
  return [`< ${invitation.creator.name}  sent an invitation to ${group} that does not list you: ignored`];
}

/**
 * What `cli chat` and `cli groups` print when someone says they cannot join a group this
 * device proposed (D28): all or nothing, so the group cannot be created. It says who said
 * so — not who they have not met, which no one says.
 */
export function groupStatusLine(
  status: { name: string },
  from: { name: string },
  what: 'cannot_join' | 'seen' | 'joined' | 'declined' | 'created' = 'cannot_join',
): string {
  switch (what) {
    case 'seen':
      return `> ${from.name} has seen the invitation to the group "${status.name}"`;
    case 'joined':
      return `> ${from.name} has joined the group "${status.name}"`;
    case 'declined':
      return `> ${from.name} declined the group "${status.name}": it cannot be created`;
    case 'created':
      return `> group "${status.name}" is created: everyone joined`;
    case 'cannot_join':
      return `> group "${status.name}" cannot be created: ${from.name} has not met everyone in it`;
  }
}

/**
 * The groups proposed, one line each, for `cli groups`: where each stands, who has seen the
 * invitation, and who asked to be counted out. Pending is as far as it goes until joining is built (D28).
 */
export function groupListLines(
  groups: Array<{
    groupId: string;
    name: string;
    state: 'pending' | 'created' | 'cannot_be_created' | 'expired';
    invited: Array<{ name: string }>;
    cannotJoin: Array<{ name: string }>;
    seen: Array<{ name: string }>;
    joined?: Array<{ name: string }>;
    declined?: Array<{ name: string }>;
    unsent?: Array<{ name: string }>;
  }>,
): string[] {
  const width = Math.max(0, ...groups.map((g) => g.name.length));
  const label = { pending: 'pending', created: 'created', cannot_be_created: 'cannot be created', expired: 'expired' } as const;
  const labelWidth = Math.max(0, ...groups.map((g) => label[g.state].length));
  const names = (members: Array<{ name: string }> = []) => joinNames(members.map((m) => m.name));
  return groups.map((group) => {
    const asked = names(group.invited);
    let about: string;
    if (group.state === 'created') {
      about = `everyone joined: ${asked}`;
    } else if (group.state === 'cannot_be_created') {
      const why = [
        ...(group.declined?.length ? [`${names(group.declined)} declined`] : []),
        ...(group.cannotJoin.length ? [`${names(group.cannotJoin)} ${group.cannotJoin.length > 1 ? 'have' : 'has'} not met everyone in it`] : []),
        ...(group.unsent?.length ? [`the server would not take the invitation to ${names(group.unsent)}`] : []),
      ];
      about = why.length > 0 ? why.join('; ') : 'a member is no longer a contact';
    } else if (group.state === 'pending') {
      about = `asked ${asked}; seen by ${names(group.seen) || 'nobody yet'}; joined: ${names(group.joined) || 'nobody yet'}`;
    } else {
      about = `a day passed, asked ${asked}: the invitations are gone`;
    }
    return `${group.name.padEnd(width)}  ${label[group.state].padEnd(labelWidth)}  ${about}  id ${group.groupId}`;
  });
}

/**
 * The invitations this device holds, one line each, for `cli invitations` (D28): to answer,
 * or what came of it. The ones to answer say how.
 */
export function invitationLines(
  invitations: Array<{
    groupId: string;
    name: string;
    creator: { name: string };
    state: 'invited' | 'joined' | 'declined' | 'cannot_join' | 'created' | 'cancelled' | 'expired';
    joinable: boolean;
  }>,
  as: string,
): string[] {
  const width = Math.max(0, ...invitations.map((i) => i.name.length));
  const label = {
    invited: 'to answer',
    joined: 'joined',
    declined: 'declined',
    cannot_join: 'cannot join',
    created: 'created',
    cancelled: 'cancelled',
    expired: 'expired',
  } as const;
  const labelWidth = Math.max(0, ...invitations.map((i) => label[i.state].length));
  return invitations.map((i) => {
    const about = {
      invited: i.joinable
        ? `from ${i.creator.name}: npm run cli -- join ${as} ${shortId(i.groupId)}   or   decline`
        : `from ${i.creator.name}`,
      joined: `from ${i.creator.name}: waiting for the others — ${i.creator.name} tells you when it is created`,
      declined: `from ${i.creator.name}: you said no`,
      cannot_join: `from ${i.creator.name}: you have not met everyone in it; ${i.creator.name} was told`,
      created: `from ${i.creator.name}: you are in it`,
      cancelled: `from ${i.creator.name}: it could not be created`,
      expired: `from ${i.creator.name}: a day passed with no group`,
    }[i.state];
    return `${i.name.padEnd(width)}  ${label[i.state].padEnd(labelWidth)}  ${about}  id ${i.groupId}`;
  });
}

/** What `cli chat` and `cli invitations` print when a group this device was invited to ends (D28). */
export function groupResultLine(invitation: { name: string; creator: { name: string } }, result: 'created' | 'cancelled'): string {
  return result === 'created'
    ? `> group "${invitation.name}" is created: everyone joined — you are in it`
    : `> group "${invitation.name}" cannot be created: ${invitation.creator.name} says so`;
}

/** The groups this device is in, one line each, for `cli groups` (D28). */
export function establishedLines(groups: Array<{ id: string; name: string }>): string[] {
  const width = Math.max(0, ...groups.map((g) => g.name.length));
  return groups.map((g) => `${g.name.padEnd(width)}  id ${g.id}`);
}

/**
 * What `cli group-create` prints once the invitations are out (D28): the group by its name,
 * its id, to whom it went, to whom it could not, and what happens next.
 */
export function proposedLines(proposal: {
  groupId: string;
  name: string;
  invited: Array<{ name: string }>;
  refused: Array<{ name: string }>;
}, { explain = true }: { explain?: boolean } = {}): string[] {
  return [
    `group "${proposal.name}" proposed, id ${proposal.groupId}`,
    ...(proposal.invited.length > 0
      ? [`  invitation sent to ${joinNames(proposal.invited.map((m) => m.name))}; each waits a day at most`]
      : []),
    ...(proposal.refused.length > 0
      ? [
          `  not sent to ${joinNames(proposal.refused.map((m) => m.name))}: the server does not have them as contacts —` +
            ' meet and add each other again',
        ]
      : []),
    ...(explain
      ? [
          '  The group is pending. Each of them checks, with their own contacts, that they have met everyone else',
          '  in it — the server was not asked, and knows nothing of the group. One who has not says so',
          '  by itself, when online, and the group cannot be created; nor can it if one declines. When everyone',
          '  has joined, it is created (see: cli groups, or cli chat).',
        ]
      : []),
  ];
}

/** The first line of `cli groups`. */
export function groupsHeading(name: string, initials: string | undefined, count: number): string {
  return `${name} (${initials ?? 'no initials'}) — ${count} group${count === 1 ? '' : 's'} proposed`;
}

/**
 * What `cli chat` and `cli groups` print when the people in a group you are in change (D28): a
 * member left — they removed someone they share the group with — or the group's creator took
 * one out. Nothing when it is you who was taken out: a contact ending is quiet (D21), and the
 * group is simply gone from your list.
 */
export function groupChangeLine(change: {
  kind: 'left' | 'removed' | 'taken_out';
  group: { name: string; creator?: { name: string } };
  member?: { name: string };
}): string | undefined {
  if (change.kind === 'taken_out' || !change.member) return undefined;
  return change.kind === 'left'
    ? `> ${change.member.name} left the group "${change.group.name}"`
    : `> ${change.member.name} was taken out of the group "${change.group.name}"${change.group.creator ? ` by ${change.group.creator.name}` : ''}`;
}

/**
 * What `cli remove` prints of the groups you shared with the one you removed (D28): the one who
 * removes leaves — unless they made the group, and then the other is taken out instead.
 */
export function removalLines(
  contact: string,
  removal: { left: Array<{ name: string }>; removed: Array<{ name: string }> },
): string[] {
  return [
    ...removal.left.map((g) => `you left the group "${g.name}": you removed someone in it, and did not make it`),
    ...removal.removed.map((g) => `${contact} is out of the group "${g.name}": you made it, so you stay`),
  ];
}

