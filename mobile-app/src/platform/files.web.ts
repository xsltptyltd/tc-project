// Files in a browser, for the app run as a web page: chosen with the browser's file
// dialog, kept as blobs in the page's memory (gone when the page closes), opened as a
// download.
import type { Fetch } from 'tc-client';
import type { KeptFile, PickedFile } from './files';

export type { KeptFile, PickedFile };

export const fetchBytes: Fetch = (url, init) => fetch(url, init as RequestInit);

const kept = new Set<string>();

/** The browser's own file dialog. Resolves undefined if the person chose nothing. */
export function pickFile(): Promise<PickedFile | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    const done = (picked: PickedFile | undefined) => {
      input.remove();
      resolve(picked);
    };
    input.addEventListener('cancel', () => done(undefined));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return done(undefined);
      done({
        name: file.name,
        ...(file.type && { type: file.type }),
        size: file.size,
        read: async () => new Uint8Array(await file.arrayBuffer()),
      });
    });
    document.body.appendChild(input);
    input.click();
  });
}

export async function keepFile(name: string, bytes: Uint8Array, type?: string): Promise<KeptFile> {
  const uri = URL.createObjectURL(new Blob([bytes as BlobPart], { type: type ?? 'application/octet-stream' }));
  kept.add(uri);
  return { uri, name, ...(type && { type }) };
}

export async function openFile(file: KeptFile): Promise<void> {
  const link = document.createElement('a');
  link.href = file.uri;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function forgetKeptFiles(): void {
  for (const uri of kept) URL.revokeObjectURL(uri);
  kept.clear();
}
