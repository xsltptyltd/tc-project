import * as Crypto from 'expo-crypto';
import { generateIdentity, init, type Identity } from 'tc-crypto';
import { deviceStorage } from './platform/storage';

const IDENTITY_KEY = 'tc.identity';

/**
 * Loads this device's identity, creating it on first launch.
 * It is kept in the platform's secure storage (Android Keystore / iOS Keychain) and is
 * readable only on this device. (In a browser, for development, it is not protected:
 * src/platform/storage.web.ts.)
 */
export async function loadOrCreateIdentity(): Promise<Identity> {
  await init({ randomBytes: Crypto.getRandomBytes });

  const stored = await deviceStorage.get(IDENTITY_KEY);
  if (stored) return JSON.parse(stored) as Identity;

  const identity = generateIdentity();
  await deviceStorage.set(IDENTITY_KEY, JSON.stringify(identity));
  return identity;
}
