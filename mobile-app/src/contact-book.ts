import { storedContactBook, storedSentBook, type ContactBook, type SentBook } from 'tc-client';
import { deviceStorage } from './platform/storage';

/**
 * This phone's contact book, in the platform's secure storage (Android Keystore / iOS
 * Keychain), readable only on this device — like the identity (D20).
 */
export function secureContactBook(): ContactBook {
  return storedContactBook(deviceStorage);
}

/**
 * What this phone sent, and to whom — ids, receivers and times, never text — the only
 * messages a read receipt is believed for (D26). In secure storage too: who was written to,
 * and when, is this phone's business. The last 200 messages: reading them all back, once
 * per run, is 26 reads of secure storage.
 */
export function secureSentBook(): SentBook {
  return storedSentBook(deviceStorage, { capacity: 200 });
}
