// What a line typed in `cli chat` means.

/** Typed on its own, takes back everything not yet delivered to the person in this chat. */
export const DELETE_COMMAND = '> delete';
/** Followed by a path, sends that file to the person in this chat, encrypted (D23, D24). */
export const FILE_COMMAND = '> file';

export type Line =
  | { kind: 'skip' }
  | { kind: 'delete' }
  | { kind: 'file'; path: string }
  | { kind: 'send'; text: string };

export function parseLine(line: string): Line {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'skip' };
  if (trimmed === DELETE_COMMAND) return { kind: 'delete' };
  if (trimmed.startsWith(`${FILE_COMMAND} `)) {
    const path = trimmed.slice(FILE_COMMAND.length).trim();
    if (path) return { kind: 'file', path };
  }
  return { kind: 'send', text: line };
}
