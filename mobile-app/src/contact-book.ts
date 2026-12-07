import * as SecureStore from 'expo-secure-store';
import { storedContactBook, storedSentBook, type ContactBook, type KeyValueStorage, type SentBook } from 'tc-client';

/** The platform's secure storage (Android Keystore / iOS Keychain), readable only on this device. */
const secureStorage: KeyValueStorage = {
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) =>
    SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  delete: (key) => SecureStore.deleteItemAsync(key),
};

/** This phone's contact book, in secure storage — like the identity (D20). */
export function secureContactBook(): ContactBook {
  return storedContactBook(secureStorage);
}

/**
 * What this phone sent, and to whom — ids, receivers and times, never text — the only
 * messages a read receipt is believed for (D26). In secure storage too: who was written to,
 * and when, is this phone's business. The last 200 messages: reading them all back, once
 * per run, is 26 reads of secure storage.
 */
export function secureSentBook(): SentBook {
  return storedSentBook(secureStorage, { capacity: 200 });
}
