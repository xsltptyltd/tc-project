// The app run as a web page, for development: a browser has no secure storage, so the
// identity — the secret key included — the contact book and the settings go in the
// page's localStorage, readable by anything that runs on this page's address. Good
// enough to try the app without a phone; NOT how a real identity may be kept.
import type { KeyValueStorage } from 'tc-client';

export const deviceStorage: KeyValueStorage = {
  get: async (key) => window.localStorage.getItem(key),
  set: async (key, value) => window.localStorage.setItem(key, value),
  delete: async (key) => window.localStorage.removeItem(key),
};

export const storageIsSecure = false;
