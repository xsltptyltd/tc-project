// What the simulations share (`npm run simulate-*`): people who are profiles in .tc/ —
// marked as simulated, so a run replaces only its own — online through the real server,
// each with their own contact book and record of what they sent, who meet in person
// through the real invitation exchange. Each simulation tells its own story with them.
import { join } from 'node:path';
import { generateIdentity, init } from 'tc-crypto';
import {
  TcClient,
  textInvitationCodec,
  type Contact,
  type IncomingMessage,
  type Invitation,
  type OpenInvitation,
} from 'tc-client';
import type { DeviceId, Initials } from 'tc-protocol';
import { Profiles } from './profile';
import { roomProximity } from './room';

export interface Person {
  name: string;
  initials: Initials;
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * What a simulation is run with: `-- --seed <n>`, for one whose choices are random (a
 * random seed otherwise, printed so the run can be made again), and `-- --replace`.
 */
export function simulationOptions(
  command: string,
  { seeded = true }: { seeded?: boolean } = {},
  args: string[] = process.argv.slice(2),
): { seed: number; replace: boolean } {
  const usage = `usage: npm run ${command} [--${seeded ? ' --seed <n>] [--' : ''} --replace]`;
  const seedAt = seeded ? args.indexOf('--seed') : -1;
  const seed = seedAt === -1 ? Math.floor(Math.random() * 1_000_000) : Number(args[seedAt + 1]);
  if (!Number.isInteger(seed) || seed < 0) fail('--seed takes a whole number');
  const known = new Set(['--replace', ...(seedAt === -1 ? [] : ['--seed', String(args[seedAt + 1])])]);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length) fail(`${usage}\nunknown: ${unknown.join(' ')}`);
  return { seed, replace: args.includes('--replace') };
}

/**
 * Before a simulation touches anything: it will not replace a profile it did not make —
 * your own `alice`, say — unless told to, and the server must answer. Resolves where the
 * server and the profiles are: TC_URL, and ./.tc.
 */
export async function prepare(command: string, people: Person[], { replace }: { replace: boolean }) {
  const url = process.env.TC_URL ?? 'ws://127.0.0.1:8787';
  const profiles = new Profiles(join(process.cwd(), '.tc'));
  const own = people.filter((p) => profiles.exists(p.name) && !profiles.load(p.name).simulated).map((p) => p.name);
  if (own.length && !replace) {
    fail(
      `these profiles exist and were not made by a simulation: ${own.join(', ')}\n` +
        `run it with -- --replace to replace them (npm run ${command} -- --replace)`,
    );
  }
  await init();
  const probe = new TcClient(generateIdentity(), url);
  await probe.connect().catch(() => fail(`cannot reach the server at ${url} — start it first: npm run dev:server`));
  await probe.close();
  return { url, profiles };
}

/** The people, as new profiles — each replacing any of the same name — marked as simulated. */
export function makeProfiles(profiles: Profiles, people: Person[]): void {
  for (const person of people) {
    profiles.remove(person.name);
    profiles.create(person.name, generateIdentity(), { initials: person.initials, simulated: true });
  }
}

/** Messages as they reach one person, handed out one at a time, in order. */
export class Inbox {
  private messages: IncomingMessage[] = [];
  private waiting: Array<(message: IncomingMessage) => void> = [];

  listen(client: TcClient): void {
    client.onMessage((message) => {
      const waiter = this.waiting.shift();
      if (waiter) waiter(message);
      else this.messages.push(message);
    });
  }

  next(): Promise<IncomingMessage> {
    const message = this.messages.shift();
    return message ? Promise.resolve(message) : new Promise((resolve) => this.waiting.push(resolve));
  }
}

/**
 * The people of a simulation, online through the server at `url`, each as their profile:
 * the keys, the contact book (D20), the record of what they sent (D26), the record of the
 * groups they proposed (D28).
 */
export class Crowd {
  private readonly clients = new Map<string, TcClient>();
  // Per inviter, who is waiting to hear of the next acceptance.
  private readonly invitees = new Map<string, Array<(contact: Contact) => void>>();

  constructor(
    readonly profiles: Profiles,
    readonly url: string,
    readonly people: Person[],
  ) {}

  /**
   * Connects `person` — anew, as opening the app again. `setup` registers what listens
   * before connecting: what waited on the server comes at once (D15).
   */
  async connect(person: Person, setup?: (client: TcClient) => void): Promise<TcClient> {
    const client = this.newClient(person);
    const waiting: Array<(contact: Contact) => void> = [];
    client.onInvitee((contact) => waiting.shift()?.(contact));
    setup?.(client);
    this.clients.set(person.name, client);
    this.invitees.set(person.name, waiting);
    await client.connect();
    return client;
  }

  /**
   * A client for `person`, as their profile — not connected, not kept: what a one-off
   * command uses (`cli send-file`), beside the app that `connect` opened.
   */
  newClient(person: Person): TcClient {
    const client = new TcClient(
      this.profiles.load(person.name),
      this.url,
      this.profiles.contactBook(person.name),
      this.profiles.sentBook(person.name),
      this.profiles.proposalBook(person.name), // the groups they proposed (D28)
      this.profiles.invitationBook(person.name), // the invitations they hold
      this.profiles.groupBook(person.name), // the groups they are in
    );
    client.setOwnInitials(person.initials); // their part in the names of their groups
    return client;
  }

  client(person: Person): TcClient {
    const client = this.clients.get(person.name);
    if (!client) throw new Error(`${person.name} was never connected`);
    return client;
  }

  byName(name: string): Person {
    const person = this.people.find((p) => p.name === name);
    if (!person) throw new Error(`nobody called ${name}`);
    return person;
  }

  idOf(person: Person): DeviceId {
    return this.profiles.load(person.name).deviceId;
  }

  /** Whether `other` is in `owner`'s own contact book. */
  async knows(owner: Person, other: Person): Promise<boolean> {
    return !!(await this.profiles.contactBook(owner.name).get(this.idOf(other)));
  }

  /** What `owner` calls `other` in its own list. */
  async nameIn(owner: Person, other: Person): Promise<string> {
    const contact = await this.profiles.contactBook(owner.name).get(this.idOf(other));
    return contact ? (contact.alias ?? contact.label) : '(not a contact)';
  }

  /** `inviter` shows a code in `room`; resolves it, and the code as read off the screen. */
  async showCode(inviter: Person, room: string): Promise<{ opened: OpenInvitation; code: Invitation }> {
    const opened = await this.client(inviter).invite(inviter.initials, roomProximity(room));
    return { opened, code: textInvitationCodec.decode(textInvitationCodec.encode(opened.invitation))! };
  }

  /**
   * `invitee` accepts `inviter`'s code in `room`; resolves each one's new contact, once
   * the inviter's device has checked the acceptance (D18).
   */
  async accept(inviter: Person, invitee: Person, code: Invitation, room: string) {
    const added = new Promise<Contact>((resolve) => this.invitees.get(inviter.name)!.push(resolve));
    const asInvitee = await this.client(invitee).accept(code, invitee.initials, roomProximity(room));
    return { asInviter: await added, asInvitee };
  }

  /** The two meet in `room`, the whole exchange; resolves each one's new contact. */
  async meet(inviter: Person, invitee: Person, room: string) {
    const { code } = await this.showCode(inviter, room);
    return this.accept(inviter, invitee, code, room);
  }

  /** Goes offline: the app closed. */
  async close(person: Person): Promise<void> {
    await this.clients.get(person.name)?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}

/** Runs `main` when `script` is the command run — not when a test imports it. */
export function runAsCommand(script: string, main: () => Promise<void>): void {
  if (process.argv[1]?.endsWith(script)) {
    main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  }
}
