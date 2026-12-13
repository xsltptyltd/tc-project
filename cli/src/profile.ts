// A local profile: ./.tc/<name>.json, unencrypted — fine for trying things out, not for
// real use. It holds the identity, once set the initials, and the contact book: the keys
// met in person (D20). Beside it, ./.tc/<name>.sent.json: what it sent, and to whom —
// message ids, receivers and times, never text — the only messages a read receipt is
// believed for (D26); and ./.tc/<name>.groups.json: the groups it proposed, who was invited
// and who said they cannot join — ids, names and device ids — the only answers believed
// (D28); ./.tc/<name>.invitations.json: the group invitations it holds, until answered or
// a day old; and ./.tc/<name>.members.json: the groups it is in (D28). On the phone the same things live in the platform's secure
// storage instead (mobile-app/src/identity.ts, mobile-app/src/contact-book.ts).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  groupKey,
  labelFor,
  storedGroupBook,
  storedInvitationBook,
  storedProposalBook,
  storedSentBook,
  type Contact,
  type ContactBook,
  type GroupBook,
  type InvitationBook,
  type KeyValueStorage,
  type ProposalBook,
  type SentBook,
} from 'tc-client';
import type { Identity } from 'tc-crypto';
import { InitialsSchema, type Initials } from 'tc-protocol';

export interface Profile extends Identity {
  /** The only name anyone else, and the backend, will see (D13). */
  initials?: Initials;
  /** The only keys this profile encrypts to and shows messages from (D20). */
  contacts?: Contact[];
  /** Made by `npm run simulate-contact-list` or `simulate-file-exchange`, which may replace it when run again. */
  simulated?: boolean;
}

/**
 * Contacts saved before labels existed get theirs now, in the order they were added —
 * as they would have then.
 */
function withLabels(contacts: Array<Omit<Contact, 'label'> & { label?: string }>): Contact[] {
  const done: Contact[] = [];
  for (const contact of contacts) {
    const label = contact.label ?? labelFor(contact.initials, done.flatMap((c) => (c.alias ? [c.label, c.alias] : [c.label])));
    done.push({ ...contact, label });
  }
  return done;
}

/**
 * What the person typed, as initials: 1 to 4 letters A–Z, in either case, stored upper
 * case. Undefined for anything else.
 */
export function parseInitials(typed: string): Initials | undefined {
  const trimmed = typed.trim();
  if (!/^[A-Za-z]+$/.test(trimmed)) return undefined;
  const parsed = InitialsSchema.safeParse(trimmed.toUpperCase());
  return parsed.success ? parsed.data : undefined;
}

export class Profiles {
  constructor(readonly dir: string) {}

  path(name: string): string {
    return join(this.dir, `${name}.json`);
  }

  exists(name: string): boolean {
    return existsSync(this.path(name));
  }

  load(name: string): Profile {
    if (!this.exists(name)) throw new Error(`no identity "${name}" — run: cli init ${name}`);
    const profile = JSON.parse(readFileSync(this.path(name), 'utf8')) as Profile;
    return profile.contacts ? { ...profile, contacts: withLabels(profile.contacts) } : profile;
  }

  create(name: string, identity: Identity, extra: Pick<Profile, 'initials' | 'simulated'> = {}): void {
    if (this.exists(name)) throw new Error(`identity "${name}" already exists`);
    this.write(name, { ...identity, ...extra });
  }

  /** Deletes a profile: its keys, initials and contacts, and its record of what it sent. */
  remove(name: string): void {
    rmSync(this.path(name), { force: true });
    rmSync(this.sentPath(name), { force: true });
    rmSync(this.groupsPath(name), { force: true });
    rmSync(this.invitationsPath(name), { force: true });
    rmSync(this.membersPath(name), { force: true });
  }

  invitationsPath(name: string): string {
    return join(this.dir, `${name}.invitations.json`);
  }

  membersPath(name: string): string {
    return join(this.dir, `${name}.members.json`);
  }

  /**
   * The group invitations this profile holds, until answered or a day old (D28): kept in
   * their own file, since the server forgot them when they arrived. Read afresh each time:
   * `chat`, `join` and `invitations` all use it.
   */
  invitationBook(name: string): InvitationBook {
    return storedInvitationBook(this.fileStorage(this.invitationsPath(name)), groupKey);
  }

  /** The groups this profile is in: those that were created (D28), for good. Read afresh each time. */
  groupBook(name: string): GroupBook {
    return storedGroupBook(this.fileStorage(this.membersPath(name)), groupKey);
  }

  groupsPath(name: string): string {
    return join(this.dir, `${name}.groups.json`);
  }

  /**
   * The groups this profile proposed, and what their invitees answered (D28), in their own
   * file: `group-create`, a chat and `groups` all use it, and answers may come a day later.
   * Read afresh for each operation.
   */
  proposalBook(name: string): ProposalBook {
    return storedProposalBook(this.fileStorage(this.groupsPath(name)));
  }

  sentPath(name: string): string {
    return join(this.dir, `${name}.sent.json`);
  }

  /**
   * What the profile sent, and to whom (D26), kept in its own file: read receipts may
   * come days later, to another run of the CLI. Read afresh each time: a chat and a
   * `send-file` run beside it write the same file.
   */
  sentBook(name: string): SentBook {
    return storedSentBook(this.fileStorage(this.sentPath(name)), { shared: true });
  }

  /** A JSON file of keys and values, read and written whole each time. */
  private fileStorage(path: string): KeyValueStorage {
    const read = (): Record<string, string> => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
    const write = (values: Record<string, string>) => {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(path, JSON.stringify(values), { mode: 0o600 });
    };
    return {
      get: async (key) => read()[key] ?? null,
      set: async (key, value) => write({ ...read(), [key]: value }),
      delete: async (key) => {
        const { [key]: _gone, ...rest } = read();
        write(rest);
      },
    };
  }

  setInitials(name: string, initials: Initials): Profile {
    const profile = { ...this.load(name), initials };
    this.write(name, profile);
    return profile;
  }

  /** The profile's contact book, read from and written to its file each time. */
  contactBook(name: string): ContactBook {
    return {
      list: async () => this.load(name).contacts ?? [],
      get: async (deviceId) => this.load(name).contacts?.find((c) => c.deviceId === deviceId),
      put: async (contact) => {
        const profile = this.load(name);
        const contacts = profile.contacts ?? [];
        const at = contacts.findIndex((c) => c.deviceId === contact.deviceId);
        // Replaced in place: the file keeps the order contacts were added in.
        const next = at === -1 ? [...contacts, contact] : contacts.map((c, i) => (i === at ? contact : c));
        this.write(name, { ...profile, contacts: next });
      },
      remove: async (deviceId) => {
        const profile = this.load(name);
        this.write(name, { ...profile, contacts: (profile.contacts ?? []).filter((c) => c.deviceId !== deviceId) });
      },
    };
  }

  private write(name: string, profile: Profile): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.path(name), JSON.stringify(profile, null, 2), { mode: 0o600 });
  }
}
