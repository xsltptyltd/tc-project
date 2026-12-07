// Sending a file (design/DECISIONS.md D22, D24). The backend never carries the bytes: it
// records who sends what to whom, and hands out links — one to the sender, to upload;
// one to each receiver who asks, to download. Only between contacts (D19).
//
// A file is uploaded once, however many receive it, and each receiver has a grant of its
// own. A receiver that has the file says so (`file_ack`) and its grant goes: no more links
// for it, while the others keep theirs. When the last grant goes, so do the bytes.
import { FILE_DOWNLOAD_LINK_TTL_SECONDS, FILE_DOWNLOAD_LINKS_MAX, type DeviceId } from 'tc-protocol';
import { newFileId } from './files';
import type { Deps } from './ports';

export async function uploadLink(
  deps: Deps,
  connectionId: string,
  from: DeviceId,
  frame: { to: DeviceId[]; size: number },
): Promise<void> {
  if (!deps.files) {
    await deps.transport.post(connectionId, { type: 'error', code: 'files_unavailable' });
    return;
  }
  // Only to contacts, every one (D19). Refused before anything is recorded.
  for (const to of frame.to) {
    if (!(await deps.contacts.isContact(from, to))) {
      await deps.transport.post(connectionId, { type: 'error', code: 'not_a_contact' });
      return;
    }
  }
  const fileId = newFileId();
  // The file lasts as long as a message may wait: a receiver who is offline can still get
  // it. The link is short: it is a bearer secret (D24).
  const lifetime = deps.messageTtlSeconds;
  const expiresIn = Math.min(deps.fileLinkTtlSeconds, lifetime);
  // The sender is taken from the connection, never from the frame. Recorded before the
  // link exists, so nothing can be uploaded that the backend does not know of.
  await deps.store.putFile({ fileId, from, to: frame.to, size: frame.size, expiresAt: deps.now() + lifetime });
  const link = await deps.files.createUploadLink(fileId, { size: frame.size, expiresInSeconds: expiresIn });
  await deps.transport.post(connectionId, {
    type: 'upload_link',
    fileId,
    to: frame.to,
    size: frame.size,
    url: link.url,
    expiresIn,
  });
}

export async function downloadLink(deps: Deps, connectionId: string, to: DeviceId, fileId: string): Promise<void> {
  if (!deps.files) {
    await deps.transport.post(connectionId, { type: 'error', code: 'files_unavailable' });
    return;
  }
  const now = deps.now();
  // This device's own grant, taken from the connection: nobody else's. And only while the
  // two are still contacts: removing a contact ends its files too.
  const grant = await deps.store.getFile(to, fileId, now);
  if (
    !grant ||
    !(await deps.contacts.isContact(to, grant.from)) ||
    // A few links for each receiver, no more: a link cannot be made single-use, and every
    // download is paid for, so links are not given without end (D27). Counted last, so
    // that only a link really given is counted.
    !(await deps.store.countDownloadLink(to, fileId, FILE_DOWNLOAD_LINKS_MAX))
  ) {
    // Unknown, expired, someone else's, already received, from a former contact, or
    // asked for too many times: the same answer for all.
    await deps.transport.post(connectionId, { type: 'error', code: 'file_invalid' });
    return;
  }
  // Shorter than an upload link, and never past the file's own end: it is used at once,
  // and can be used again until it expires (D27).
  const expiresIn = Math.min(deps.fileLinkTtlSeconds, FILE_DOWNLOAD_LINK_TTL_SECONDS, grant.expiresAt - now);
  const link = await deps.files.createDownloadLink(fileId, { expiresInSeconds: expiresIn });
  await deps.transport.post(connectionId, {
    type: 'download_link',
    fileId,
    from: grant.from,
    size: grant.size,
    url: link.url,
    expiresIn,
  });
}

/**
 * The receiver has the file: its grant goes, and with the last grant, the file. The same
 * answer whatever there was to release; the sender is not told (D14).
 */
export async function fileAck(deps: Deps, connectionId: string, to: DeviceId, fileId: string): Promise<void> {
  if (await deps.store.releaseFile(to, fileId)) await deps.files?.deleteFile(fileId);
  await deps.transport.post(connectionId, { type: 'file_acked', fileId });
}
