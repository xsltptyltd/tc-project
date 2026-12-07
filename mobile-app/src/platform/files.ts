// Files on the phone: choosing one to send, keeping one received, opening it. In a
// browser: files.web.ts. Whole files as bytes, so small ones only (tc-client's
// FILE_IN_MEMORY_MAX_BYTES).
//
// Received files go in the app's cache, in a folder emptied every time the app starts:
// like messages, they are not kept once the app is closed (D9). To keep one, the person
// opens it and saves it elsewhere.
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import * as Sharing from 'expo-sharing';
import type { Fetch } from 'tc-client';

export interface PickedFile {
  name: string;
  type?: string;
  /** undefined when the picker could not say; then it is only known once read */
  size?: number;
  read(): Promise<Uint8Array>;
}

export interface KeptFile {
  /** where it is, for an <Image> or to open it */
  uri: string;
  name: string;
  type?: string;
}

/** React Native's own fetch cannot give a response's bytes; Expo's can. */
// (It takes a Uint8Array as a body, whatever its types say.)
export const fetchBytes: Fetch = (url, init) => expoFetch(url, init as Parameters<typeof expoFetch>[1]);

const received = () => new Directory(Paths.cache, 'received');

/** Lets the person choose one file. Resolves undefined if they chose none. */
export async function pickFile(): Promise<PickedFile | undefined> {
  // Not copied into the app's cache: the file is read where it is, with the permission
  // the person gave by choosing it. (The picker says its name and type; the file system
  // alone only knows the system's own reference to it.)
  const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: false, multiple: false });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return undefined;
  return {
    name: asset.name,
    ...(asset.mimeType && { type: asset.mimeType }),
    ...(typeof asset.size === 'number' && { size: asset.size }),
    read: () => new File(asset.uri).bytes(),
  };
}

/** Keeps a file under `name` — a plain file name, already made safe — until the app starts again. */
export async function keepFile(name: string, bytes: Uint8Array, type?: string): Promise<KeptFile> {
  const directory = received();
  if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
  // A folder of its own for each, so two files of the same name never meet.
  const own = new Directory(directory, `${Date.now()}-${Math.floor(Math.random() * 1e9)}`);
  own.create();
  const file = new File(own, name);
  file.create();
  await file.write(bytes);
  return { uri: file.uri, name, ...(type && { type }) };
}

/** Hands a kept file to the phone: open it in another app, or save it somewhere. */
export async function openFile(file: KeptFile): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) throw new Error('this phone cannot open files from here');
  await Sharing.shareAsync(file.uri, { ...(file.type && { mimeType: file.type }), dialogTitle: file.name });
}

/** Forgets every file kept: called when the app starts, and when a contact goes. */
export function forgetKeptFiles(): void {
  try {
    const directory = received();
    if (directory.exists) directory.delete();
  } catch {
    // nothing kept, or the cache was already cleared
  }
}
