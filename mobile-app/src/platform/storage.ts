// Where this device keeps what must survive the app closing: its identity, its contact
// book, its settings. On a phone, the platform's secure storage (Android Keystore / iOS
// Keychain), readable only on this device. In a browser: storage.web.ts.
import * as SecureStore from 'expo-secure-store';
import type { KeyValueStorage } from 'tc-client';

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const deviceStorage: KeyValueStorage = {
  get: (key) => SecureStore.getItemAsync(key, options),
  set: (key, value) => SecureStore.setItemAsync(key, value, options),
  delete: (key) => SecureStore.deleteItemAsync(key, options),
};

/** Whether what is kept here is protected by the device. False in a browser. */
export const storageIsSecure = true;
