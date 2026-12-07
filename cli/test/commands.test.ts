import { describe, expect, it } from 'vitest';
import {
  DELETED_LINE,
  downloadedLines,
  incomingLine,
  parseLine,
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

  it('says so when there was nothing new to say', () => {
    expect(seenLine({ messages: 0, files: 0 })).toBe('> seen: nothing new to tell them');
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
