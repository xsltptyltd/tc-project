import {
  groupKey,
  storedContactBook,
  storedGroupBook,
  storedInvitationBook,
  storedProposalBook,
  storedSentBook,
  type ContactBook,
  type GroupBook,
  type InvitationBook,
  type ProposalBook,
  type SentBook,
} from 'tc-client';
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

/** The groups this phone proposed, and what each invitee answered (D28): in secure storage, ids only. */
export function secureProposalBook(): ProposalBook {
  return storedProposalBook(deviceStorage);
}

/** The group invitations this phone holds, until answered or a day old (D28). */
export function secureInvitationBook(): InvitationBook {
  return storedInvitationBook(deviceStorage, groupKey);
}

/** The groups this phone is in, with their nicknames — which never leave it (D29). */
export function secureGroupBook(): GroupBook {
  return storedGroupBook(deviceStorage, groupKey);
}
