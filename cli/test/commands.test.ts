import { describe, expect, it } from 'vitest';
import { parseLine } from '../src/commands';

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
