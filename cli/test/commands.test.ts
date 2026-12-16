import { describe, expect, it } from 'vitest';
import {
  DELETED_LINE,
  downloadedLines,
  establishedLines,
  groupSentLines,
  matchGroup,
  groupChangeLine,
  groupInviteLines,
  groupListLines,
  groupResultLine,
  invitationLines,
  groupStatusLine,
  incomingLine,
  joinNames,
  parseLine,
  removalLines,
  READ_EXCERPT_LENGTH,
  readLines,
  savedLine,
  seenLine,
  type Sent,
} from '../src/commands';

describe('a line typed in the chat', () => {
  it('"> delete" takes back what was not delivered', () => {
    expect(parseLine('> delete')).toEqual({ kind: 'delete' });
    expect(parseLine('  > delete  ')).toEqual({ kind: 'delete' });
  });

  it.each(['>delete', '> delete please', '> DELETE', 'delete', 'please > delete'])(
    '%j is an ordinary message',
    (line) => {
      expect(parseLine(line)).toEqual({ kind: 'send', text: line });
    },
  );

  it('is sent as typed', () => {
    expect(parseLine('  see you at 8 ')).toEqual({ kind: 'send', text: '  see you at 8 ' });
  });

  it('is skipped when blank', () => {
    expect(parseLine('   ')).toEqual({ kind: 'skip' });
  });
});

describe('"> file <path>" in the chat', () => {
  it('sends that file', () => {
    expect(parseLine('> file ./photo.png')).toEqual({ kind: 'file', path: './photo.png' });
    expect(parseLine('  > file   my photo.png  ')).toEqual({ kind: 'file', path: 'my photo.png' });
  });

  it('is an ordinary message without a path, or not at the start', () => {
    expect(parseLine('> file')).toEqual({ kind: 'send', text: '> file' });
    expect(parseLine('> files are nice')).toEqual({ kind: 'send', text: '> files are nice' });
    expect(parseLine('see > file x')).toEqual({ kind: 'send', text: 'see > file x' });
  });
});

describe('a message of yours, once read (D26)', () => {
  const now = new Date(2026, 11, 5, 10, 30);
  const inThisChat = (sent: Sent) => readLines({ name: 'BB', messages: [{ sent, sentAt: 0 }] }, now).join('\n');
  const at = (day: number, hours: number, minutes: number) => Math.floor(new Date(2026, 11, day, hours, minutes).getTime() / 1000);

  it('is quoted, when sent from this chat, so you know which', () => {
    expect(inThisChat({ text: 'see you at 8' })).toBe('> read: "see you at 8"');
  });

  it('is quoted on one line, and shortened', () => {
    expect(inThisChat({ text: '  one\n two  ' })).toBe('> read: "one two"');
    const long = 'a'.repeat(READ_EXCERPT_LENGTH + 10);
    expect(inThisChat({ text: long })).toBe(`> read: "${'a'.repeat(READ_EXCERPT_LENGTH - 1)}…"`);
    expect(inThisChat({ text: 'a'.repeat(READ_EXCERPT_LENGTH) })).toBe(`> read: "${'a'.repeat(READ_EXCERPT_LENGTH)}"`);
  });

  it('names a file by its name', () => {
    expect(inThisChat({ file: 'holiday.jpg' })).toBe('> read: [file: holiday.jpg]');
  });

  it('says who read it and when it was sent, when it was sent before this chat — days ago, say', () => {
    expect(readLines({ name: 'Tennis Ann', messages: [{ sentAt: at(1, 14, 2) }] }, now)).toEqual([
      '> read by Tennis Ann: your message sent on 1 Dec at 14:02',
    ]);
  });

  it('counts those sent within the same minute together, oldest first, after the lines of this chat', () => {
    const messages = [
      { sentAt: at(5, 9, 10) },
      { sentAt: at(1, 14, 2) },
      { sent: { text: 'see you' }, sentAt: at(5, 10, 29) },
      { sentAt: at(5, 9, 10) + 30 },
    ];
    expect(readLines({ name: 'BB', messages }, now)).toEqual([
      '> read: "see you"',
      '> read by BB: your message sent on 1 Dec at 14:02',
      '> read by BB: your 2 messages sent today at 09:10',
    ]);
  });
});

describe('a file of yours, once downloaded (D26)', () => {
  const now = new Date(2026, 11, 5, 10, 30);
  const at = (day: number, hours: number, minutes: number) => Math.floor(new Date(2026, 11, day, hours, minutes).getTime() / 1000);

  it('says who has it, by its name when sent from this chat', () => {
    expect(downloadedLines({ name: 'BB', files: [{ sent: { file: 'holiday.jpg' }, sentAt: 0 }] }, now)).toEqual([
      '> BB has [file: holiday.jpg]',
    ]);
  });

  it('says who has it, and when it was sent, when it was sent from elsewhere — send-file, another chat', () => {
    expect(downloadedLines({ name: 'Tennis Ann', files: [{ sentAt: at(5, 9, 10) }] }, now)).toEqual([
      '> Tennis Ann has your file sent today at 09:10',
    ]);
  });

  it('counts files sent within the same minute together', () => {
    const files = [{ sentAt: at(5, 9, 10) }, { sentAt: at(5, 9, 10) + 20 }, { sent: { file: 'a.png' }, sentAt: 0 }];
    expect(downloadedLines({ name: 'BB', files }, now)).toEqual(['> BB has [file: a.png]', '> BB has your 2 files sent today at 09:10']);
  });

  it('is one line per receiver: each receipt names one', () => {
    const lines = ['BB', 'CD', 'EF'].flatMap((name) => downloadedLines({ name, files: [{ sent: { file: 'x.pdf' }, sentAt: 0 }] }, now));
    expect(lines).toEqual(['> BB has [file: x.pdf]', '> CD has [file: x.pdf]', '> EF has [file: x.pdf]']);
  });

  it('is nothing when nothing was downloaded', () => {
    expect(downloadedLines({ name: 'BB', files: [] }, now)).toEqual([]);
  });
});

describe('"> seen" in the chat (D26)', () => {
  it('tells them what was shown', () => {
    expect(parseLine('> seen')).toEqual({ kind: 'seen' });
    expect(parseLine('  > seen  ')).toEqual({ kind: 'seen' });
  });

  it.each(['>seen', '> seen it', '> SEEN', 'seen', 'I have > seen'])('%j is an ordinary message', (line) => {
    expect(parseLine(line)).toEqual({ kind: 'send', text: line });
  });

  it('says how many messages it said were read, and files downloaded', () => {
    expect(seenLine({ messages: 1, files: 0 })).toBe('> seen: told them 1 message read');
    expect(seenLine({ messages: 3, files: 0 })).toBe('> seen: told them 3 messages read');
    expect(seenLine({ messages: 0, files: 2 })).toBe('> seen: told them 2 files downloaded');
    expect(seenLine({ messages: 2, files: 1 })).toBe('> seen: told them 2 messages read, and 1 file downloaded');
  });

  it('says how many group invitations it said were seen (D28)', () => {
    expect(seenLine({ messages: 0, files: 0, invitations: 1 })).toBe('> seen: told them 1 group invitation seen');
    expect(seenLine({ messages: 0, files: 0, invitations: 2 })).toBe('> seen: told them 2 group invitations seen');
    expect(seenLine({ messages: 1, files: 0, invitations: 1 })).toBe(
      '> seen: told them 1 message read, and 1 group invitation seen',
    );
    expect(seenLine({ messages: 2, files: 1, invitations: 1 })).toBe(
      '> seen: told them 2 messages read, and 1 file downloaded, and 1 group invitation seen',
    );
  });

  it('says so when there was nothing new to say', () => {
    expect(seenLine({ messages: 0, files: 0 })).toBe('> seen: nothing new to tell them');
    expect(seenLine({ messages: 0, files: 0, invitations: 0 })).toBe('> seen: nothing new to tell them');
  });
});

describe('what cli chat prints of what it receives', () => {
  it('a message: who sent it, and its text', () => {
    expect(incomingLine({ name: 'AZ', text: 'see you at 8' })).toBe('< AZ  see you at 8');
  });

  it('a file: its name and size, and the text with it, if any', () => {
    expect(incomingLine({ name: 'AZ', text: 'from the trip', file: { name: 'holiday.jpg', size: 200000 } })).toBe(
      '< AZ  [file: holiday.jpg, 200000 bytes]  from the trip',
    );
    expect(incomingLine({ name: 'AZ', text: '', file: { size: 10 } })).toBe('< AZ  [file: a file, 10 bytes]');
  });

  it('a file kept, and what "> delete" can say', () => {
    expect(savedLine('.tc/received/bob/holiday.jpg')).toBe('  saved .tc/received/bob/holiday.jpg: verified, and gone from the server for you');
    expect(DELETED_LINE).toMatch(/^> deleted the messages they had not received yet/);
  });
});

describe('what cli chat prints of a group invitation (D28)', () => {
  const invitation = { creator: { name: 'AZ' }, name: 'AZ - BB - CD', groupId: 'abcdefghijklmnopqrstuv', strangers: 0, listed: true, joinable: true };

  it('joinable: who asks, the group — named by its members — and that everyone is known', () => {
    expect(groupInviteLines(invitation)).toEqual([
      '< AZ  invites you to the group "AZ - BB - CD" — you know everyone in it',
    ]);
  });

  it('joinable, in someone\'s chat: and how to answer, with the start of the id', () => {
    expect(groupInviteLines(invitation, 'bob')).toEqual([
      '< AZ  invites you to the group "AZ - BB - CD" — you know everyone in it',
      '  npm run cli -- join bob abcdefgh      or      npm run cli -- decline bob abcdefgh',
    ]);
  });

  it('not joinable: nothing to answer — it was answered by itself', () => {
    expect(groupInviteLines({ ...invitation, strangers: 1, joinable: false }, 'bob').join('\n')).not.toContain('npm run cli');
  });

  it('not joinable: how many people are not known, shown as ? in the name — and nothing else', () => {
    expect(groupInviteLines({ ...invitation, name: 'AZ - BB - ?', strangers: 1, joinable: false })).toEqual([
      '< AZ  invites you to the group "AZ - BB - ?" — you cannot join: you have not met 1 person in it',
      '  AZ is told that you cannot join — and not why, or who you have not met',
    ]);
    expect(groupInviteLines({ ...invitation, name: 'AZ - ? - ? - ?', strangers: 3, joinable: false })[0]).toBe(
      '< AZ  invites you to the group "AZ - ? - ? - ?" — you cannot join: you have not met 3 people in it',
    );
  });

  it('not joinable and no stranger: the list is not about this person', () => {
    expect(groupInviteLines({ ...invitation, strangers: 0, joinable: false })).toEqual([
      '< AZ  sent an invitation to the group "AZ - BB - CD" that does not list you: ignored',
    ]);
  });

  it('says what the invitee\'s device told the creator — only when it did', () => {
    const lines = (listed: boolean) =>
      groupInviteLines({ ...invitation, strangers: 2, listed, joinable: false });
    expect(lines(true)).toContain('  AZ is told that you cannot join — and not why, or who you have not met');
    expect(lines(false).join('\n')).not.toContain('is told');
  });

  it('joins names as people say them', () => {
    expect(joinNames([])).toBe('');
    expect(joinNames(['BB'])).toBe('BB');
    expect(joinNames(['BB', 'CD'])).toBe('BB and CD');
    expect(joinNames(['BB', 'CD', 'EF'])).toBe('BB, CD and EF');
  });
});

describe('what cli prints of the groups this device proposed (D28)', () => {
  it('a group someone cannot join: who said so — and that the group cannot be created', () => {
    expect(groupStatusLine({ name: 'AZ - BB - CD' }, { name: 'BB' })).toBe(
      '> group "AZ - BB - CD" cannot be created: BB has not met everyone in it',
    );
  });

  it('a group invitation someone has seen: who', () => {
    expect(groupStatusLine({ name: 'AZ - BB - CD' }, { name: 'BB' }, 'seen')).toBe(
      '> BB has seen the invitation to the group "AZ - BB - CD"',
    );
  });

  it('joining, declining, and the group created', () => {
    const status = { name: 'AZ - BB - CD' };
    expect(groupStatusLine(status, { name: 'BB' }, 'joined')).toBe('> BB has joined the group "AZ - BB - CD"');
    expect(groupStatusLine(status, { name: 'BB' }, 'declined')).toBe('> BB declined the group "AZ - BB - CD": it cannot be created');
    expect(groupStatusLine(status, { name: 'CD' }, 'created')).toBe('> group "AZ - BB - CD" is created: everyone joined');
  });

  it('how a group ends, said to those invited', () => {
    const invitation = { name: 'AZ - BB - CD', creator: { name: 'AZ' } };
    expect(groupResultLine(invitation, 'created')).toBe('> group "AZ - BB - CD" is created: everyone joined — you are in it');
    expect(groupResultLine(invitation, 'cancelled')).toBe('> group "AZ - BB - CD" cannot be created: AZ says so');
  });

  it('lists who has seen the invitation, while pending', () => {
    const group = { groupId: 'ID', name: 'AZ - BB - CD', state: 'pending' as const, invited: [{ name: 'BB' }, { name: 'CD' }], cannotJoin: [], seen: [{ name: 'BB' }, { name: 'CD' }], joined: [{ name: 'BB' }] };
    expect(groupListLines([group])).toEqual([
      'AZ - BB - CD  pending  asked BB and CD; seen by BB and CD; joined: BB  id ID',
    ]);
  });

  it('says a member is gone when nobody who failed it is left to name', () => {
    const gone = { groupId: 'ID', name: 'AZ - BB', state: 'cannot_be_created' as const, invited: [{ name: 'BB' }], cannotJoin: [], seen: [] };
    expect(groupListLines([gone])).toEqual(['AZ - BB  cannot be created  a member is no longer a contact  id ID']);
  });

  it('says who declined, and that the server would not take an invitation', () => {
    const group = { groupId: 'ID', name: 'AZ - BB - CD', state: 'cannot_be_created' as const, invited: [{ name: 'BB' }, { name: 'CD' }], cannotJoin: [{ name: 'CD' }], seen: [], declined: [{ name: 'BB' }], unsent: [{ name: 'EF' }] };
    expect(groupListLines([group])).toEqual([
      'AZ - BB - CD  cannot be created  BB declined; CD has not met everyone in it; the server would not take the invitation to EF  id ID',
    ]);
  });

  it('a group created: everyone who joined', () => {
    const group = { groupId: 'ID', name: 'AZ - BB - CD', state: 'created' as const, invited: [{ name: 'BB' }, { name: 'CD' }], cannotJoin: [], seen: [], joined: [{ name: 'BB' }, { name: 'CD' }] };
    expect(groupListLines([group])).toEqual(['AZ - BB - CD  created  everyone joined: BB and CD  id ID']);
  });

  it('lists each group: where it stands, and what is known', () => {
    const group = (extra: object) => ({ groupId: 'ID', name: 'AZ - BB - CD', state: 'pending' as const, invited: [{ name: 'BB' }, { name: 'CD' }], cannotJoin: [], seen: [], ...extra });
    expect(
      groupListLines([
        group({}),
        group({ name: 'AZ - BB - EF', state: 'cannot_be_created', cannotJoin: [{ name: 'BB' }] }),
        group({ name: 'AZ - CD - EF', state: 'cannot_be_created', cannotJoin: [{ name: 'BB' }, { name: 'CD' }] }),
        group({ name: 'AZ - GH - IJ', state: 'expired' }),
      ]),
    ).toEqual([
      'AZ - BB - CD  pending            asked BB and CD; seen by nobody yet; joined: nobody yet  id ID',
      'AZ - BB - EF  cannot be created  BB has not met everyone in it  id ID',
      'AZ - CD - EF  cannot be created  BB and CD have not met everyone in it  id ID',
      'AZ - GH - IJ  expired            a day passed, asked BB and CD: the invitations are gone  id ID',
    ]);
    expect(groupListLines([])).toEqual([]);
  });
});

describe('what cli prints of the invitations this device holds (D28)', () => {
  const view = (state: 'invited' | 'joined' | 'declined' | 'cannot_join' | 'created' | 'cancelled' | 'expired', joinable = true) => ({
    groupId: 'abcdefghijklmnopqrstuv',
    name: 'AZ - BB - CD',
    creator: { name: 'AZ' },
    state,
    joinable,
  });

  it('one to answer says how, and with what', () => {
    expect(invitationLines([view('invited')], 'bob')).toEqual([
      'AZ - BB - CD  to answer  from AZ: npm run cli -- join bob abcdefgh   or   decline  id abcdefghijklmnopqrstuv',
    ]);
  });

  it('the others say what became of them', () => {
    const about = (state: Parameters<typeof view>[0]) => invitationLines([view(state)], 'bob')[0]!;
    expect(about('joined')).toContain('waiting for the others — AZ tells you when it is created');
    expect(about('declined')).toContain('you said no');
    expect(about('cannot_join')).toContain('you have not met everyone in it; AZ was told');
    expect(about('created')).toContain('you are in it');
    expect(about('cancelled')).toContain('it could not be created');
    expect(about('expired')).toContain('a day passed with no group');
  });

  it('and the groups this device is in', () => {
    expect(establishedLines([{ id: 'ID1', name: 'AZ - BB - CD' }, { id: 'ID2', name: 'AZ - BB' }])).toEqual([
      'AZ - BB - CD  id ID1',
      'AZ - BB       id ID2',
    ]);
  });
});

describe('what cli prints when the people in a group change (D28)', () => {
  const group = { name: 'AZ - CD', creator: { name: 'AZ' } };

  it('a member left: who, and the group as it is now', () => {
    expect(groupChangeLine({ kind: 'left', group, member: { name: 'BB' } })).toBe('> BB left the group "AZ - CD"');
  });

  it('the creator took a member out: who, and by whom', () => {
    expect(groupChangeLine({ kind: 'removed', group: { name: 'AZ - BB' }, member: { name: 'CD' } })).toBe(
      '> CD was taken out of the group "AZ - BB"',
    );
    expect(groupChangeLine({ kind: 'removed', group: { name: 'BB - CD', creator: { name: 'Coach' } }, member: { name: 'EF' } })).toBe(
      '> EF was taken out of the group "BB - CD" by Coach',
    );
  });

  it('nothing when you are the one taken out: a contact ending is quiet (D21)', () => {
    expect(groupChangeLine({ kind: 'taken_out', group })).toBeUndefined();
  });

  it('and what `cli remove` says of the groups shared: you leave — unless you made them', () => {
    expect(removalLines('CD', { left: [{ name: 'AZ - BB - CD' }], removed: [] })).toEqual([
      'you left the group "AZ - BB - CD": you removed someone in it, and did not make it',
    ]);
    expect(removalLines('CD', { left: [], removed: [{ name: 'AZ - BB - CD' }] })).toEqual([
      'CD is out of the group "AZ - BB - CD": you made it, so you stay',
    ]);
    expect(removalLines('CD', { left: [], removed: [] })).toEqual([]);
  });
});

describe('a group that exists (D29)', () => {
  it('"> to" chooses who the next lines go to — a contact or a group, as it is spelled', () => {
    expect(parseLine('> to BB')).toEqual({ kind: 'to', who: 'BB' });
    expect(parseLine('  > to   Climbing club ')).toEqual({ kind: 'to', who: 'Climbing club' });
    expect(parseLine('> to')).toEqual({ kind: 'send', text: '> to' });
    expect(parseLine('> tomorrow')).toEqual({ kind: 'send', text: '> tomorrow' });
  });

  it('a message says which group it was said in, or that it is one you are not in', () => {
    expect(incomingLine({ name: 'AZ', text: 'hi', group: { name: 'AZ - BB - CD' } })).toBe('< AZ [AZ - BB - CD]  hi');
    expect(incomingLine({ name: 'AZ', text: 'hi', group: {} })).toBe('< AZ [a group you are not in]  hi');
    expect(incomingLine({ name: 'AZ', text: 'x', file: { size: 10 }, group: { name: 'Team' } })).toBe(
      '< AZ [Team]  [file: a file, 10 bytes]  x',
    );
  });

  it('shows a group by its nickname, and its members after it', () => {
    expect(
      establishedLines([
        { id: 'ID1', name: 'Team', nickname: 'Team', membersName: 'AZ - BB - CD' },
        { id: 'ID2', name: 'AZ - BB', membersName: 'AZ - BB' },
      ]),
    ).toEqual(['Team (AZ - BB - CD)  id ID1', 'AZ - BB              id ID2']);
  });

  it('finds a group by nickname, by its members, or by the start of its id — and only if one', () => {
    const groups = [
      { id: 'abcdef1234567890', name: 'Team', nickname: 'Team', membersName: 'AZ - BB - CD' },
      { id: 'abcdxx0000000000', name: 'AZ - BB - EF', membersName: 'AZ - BB - EF' },
    ];
    expect(matchGroup(groups, 'Team')).toEqual({ group: groups[0] });
    expect(matchGroup(groups, 'AZ - BB - CD')).toEqual({ group: groups[0] });
    expect(matchGroup(groups, 'AZ - BB - EF')).toEqual({ group: groups[1] });
    expect(matchGroup(groups, 'abcdef')).toEqual({ group: groups[0] });
    expect(matchGroup(groups, 'abcd')).toEqual({ error: '"abcd" means 2 groups: give more of its id' });
    expect(matchGroup(groups, 'abc')).toMatchObject({ error: expect.stringContaining('no group of yours') });
    expect(matchGroup(groups, 'Nope')).toMatchObject({ error: expect.stringContaining('no group of yours') });
  });

  it('says who a message to a group went to, and who it did not', () => {
    expect(
      groupSentLines({ group: { name: 'Team' }, sent: [{ to: { name: 'BB' } }, { to: { name: 'CD' } }], failed: [] }),
    ).toEqual(['> sent to BB and CD in "Team"']);
    expect(
      groupSentLines({
        group: { name: 'Team' },
        sent: [{ to: { name: 'BB' } }],
        failed: [
          { to: { name: 'CD' }, reason: 'not_a_contact' },
          { to: { name: 'EF' }, reason: 'not_sent' },
        ],
      }),
    ).toEqual([
      '> sent to BB in "Team"',
      '  not sent to CD: the server does not have them as a contact — meet and add each other again',
      '  not sent to EF',
    ]);
  });

  it('says when a group was deleted, and what the check at its creation found', () => {
    const group = { name: 'AZ - BB - CD', creator: { name: 'AZ' } };
    expect(groupChangeLine({ kind: 'deleted', group })).toBe('> the group "AZ - BB - CD" was deleted by AZ: you are out of it');
    expect(groupChangeLine({ kind: 'verified', group, member: { name: 'BB' } })).toBe('> BB holds the same group "AZ - BB - CD" as you');
    expect(groupChangeLine({ kind: 'mismatch', group, member: { name: 'BB' } })).toContain('BB holds another list for the group "AZ - BB - CD"');
    expect(groupChangeLine({ kind: 'mismatch', group, member: { name: 'BB' } })).toContain('You are out of it');
  });
});
