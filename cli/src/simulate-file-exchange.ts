// `npm run simulate-file-exchange`: five people meet, then send each other encrypted files
// through the real backend and the real file links (design/DECISIONS.md D22–D24).
//
// Everything goes the way it does by hand: each person is a profile in .tc/, connected to
// the dev server. For each file, the sender encrypts it once with a new key, asks for one
// upload link for all its receivers, uploads it once, and sends each receiver a message
// carrying the file — its id, key and check value. A receiver reads the message, asks for
// its own download link, downloads, verifies and decrypts — then tells the backend it has
// the file. One person is offline the whole time: her files wait for her.
//
// Then a file shared by two is followed step by step — gone for the one who has it, kept
// for the one still waiting, deleted after the last — and what must be refused is tried,
// and shown refused: more bytes than asked for, someone else's file, one's own file, a
// stranger, a link edited by hand, a file altered on the way, another file made with the
// same key, the wrong key, a file from a contact who has since been removed. Afterwards,
// try it yourself: the run prints a `cli send-file` to try.
//
// The random choices come from a seed, printed at the start: `-- --seed <n>` makes the
// same run again. The server needs to be running (npm run dev:server).
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { decryptFile, encryptedFileSize, encryptFile, FileRejected, generateIdentity, init, newFileKey } from 'tc-crypto';
import {
  NotAContact,
  ServerError,
  TcClient,
  textInvitationCodec,
  type Contact,
  type IncomingMessage,
} from 'tc-client';
import type { FileAttachment, Initials } from 'tc-protocol';
import { uploadEncrypted } from './file-transfer';
import { Profiles } from './profile';
import { random } from './random';
import { roomProximity } from './room';

export interface Person {
  name: string;
  initials: Initials;
}

const PEOPLE: Person[] = [
  { name: 'nora', initials: 'NB' }, // Nora Bell
  { name: 'oscar', initials: 'OW' }, // Oscar White
  { name: 'priya', initials: 'PS' }, // Priya Shah
  { name: 'quinn', initials: 'QT' }, // Quinn Taylor
  { name: 'rosa', initials: 'RM' }, // Rosa Martin
];
/** The two who never meet: someone to refuse. */
const NEVER_MET: [string, string] = ['quinn', 'rosa'];
/** Offline while files are sent; her files wait for her. */
const AWAY = 'rosa';
const ROOM = 'office';
const NAMES = ['holiday', 'receipt', 'scan', 'photo', 'notes', 'recording', 'drawing'];
const EXTENSIONS = ['jpg', 'png', 'pdf', 'txt', 'm4a'];
/** Files sent between contacts, each to be received intact by each of its receivers. */
const FILES = 12;
const MIN_BYTES = 200;
const MAX_BYTES = 64 * 1024;

export interface FileExchangeResult {
  people: Person[];
  /** Contacts made, each counted once. */
  contacts: number;
  /** Files sent: each encrypted once and uploaded once. */
  files: number;
  /** A file reaching one of its receivers — several for a shared file. */
  deliveries: number;
  /** Of those, how many were decrypted exactly as they were sent. */
  intact: number;
  /** Of those, how many had waited for a receiver who was offline. */
  waited: number;
  /** What was tried that must be refused — and was, or the run would have stopped. */
  refused: string[];
}

/** Something that must be refused was not, or a file did not arrive: the run stops there. */
export class NotRefused extends Error {}

/** Messages as they reach one person, handed out one at a time, in order. */
class Inbox {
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

/** Fisher–Yates, with the run's own random numbers. */
function shuffled<T>(items: T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function options() {
  const args = process.argv.slice(2);
  const seedAt = args.indexOf('--seed');
  const seed = seedAt === -1 ? Math.floor(Math.random() * 1_000_000) : Number(args[seedAt + 1]);
  if (!Number.isInteger(seed) || seed < 0) fail('--seed takes a whole number');
  const known = new Set(['--seed', '--replace', String(args[seedAt + 1])]);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length) {
    fail(`usage: npm run simulate-file-exchange [-- --seed <n>] [-- --replace]\nunknown: ${unknown.join(' ')}`);
  }
  return { seed, replace: args.includes('--replace') };
}

async function main(): Promise<void> {
  const { seed, replace } = options();
  const url = process.env.TC_URL ?? 'ws://127.0.0.1:8787';
  const profiles = new Profiles(join(process.cwd(), '.tc'));

  // Never overwrite a profile made by hand without being told to.
  const own = PEOPLE.filter((p) => profiles.exists(p.name) && !profiles.load(p.name).simulated).map((p) => p.name);
  if (own.length && !replace) {
    fail(
      `these profiles exist and were not made by a simulation: ${own.join(', ')}\n` +
        `run it with -- --replace to replace them (npm run simulate-file-exchange -- --replace)`,
    );
  }

  await init();
  // Is the server there? Checked before any profile is touched.
  const probe = new TcClient(generateIdentity(), url);
  await probe.connect().catch(() => fail(`cannot reach the server at ${url} — start it first: npm run dev:server`));
  await probe.close();

  console.log(`seed ${seed} — the same run again: npm run simulate-file-exchange -- --seed ${seed}`);
  try {
    await simulateFileExchange({ url, profiles, seed, log: console.log });
  } catch (error) {
    if (error instanceof ServerError && error.code === 'files_unavailable') fail('this server keeps no files');
    if (error instanceof NotRefused) fail(`PROBLEM: ${error.message}`);
    throw error;
  }
}

/**
 * Makes the five profiles, replacing any of the same names, has them meet and send each
 * other files through the server at `url`. `log` gets what the command prints. Throws
 * `NotRefused` if anything that must be refused is not, or a file does not arrive intact.
 */
export async function simulateFileExchange({
  url,
  profiles,
  seed,
  log = () => {},
}: {
  url: string;
  profiles: Profiles;
  seed: number;
  log?: (line: string) => void;
}): Promise<FileExchangeResult> {
  const rng = random(seed);
  for (const person of PEOPLE) {
    profiles.remove(person.name);
    profiles.create(person.name, generateIdentity(), { initials: person.initials, simulated: true });
  }

  // Everyone online, each with their own contact book — their profile file.
  const clients = new Map<string, TcClient>();
  const inboxes = new Map(PEOPLE.map((p) => [p.name, new Inbox()]));
  const nextInvitee = new Map<string, Array<(contact: Contact) => void>>();
  const online = async (person: Person) => {
    const client = new TcClient(profiles.load(person.name), url, profiles.contactBook(person.name));
    const waiting: Array<(contact: Contact) => void> = [];
    client.onInvitee((contact) => waiting.shift()?.(contact));
    inboxes.get(person.name)!.listen(client);
    clients.set(person.name, client);
    nextInvitee.set(person.name, waiting);
    // Connecting fetches whatever waited (D15).
    await client.connect();
  };
  for (const person of PEOPLE) await online(person);
  const client = (person: Person) => clients.get(person.name)!;
  const idOf = (person: Person) => profiles.load(person.name).deviceId;
  const byName = (name: string) => PEOPLE.find((p) => p.name === name)!;
  const knows = async (owner: Person, other: Person) => !!(await profiles.contactBook(owner.name).get(idOf(other)));
  /** What `owner` calls `other` in its own list. */
  const nameIn = async (owner: Person, other: Person) => {
    const contact = await profiles.contactBook(owner.name).get(idOf(other));
    return contact ? (contact.alias ?? contact.label) : '(not a contact)';
  };

  /** Encrypts `plain` once, uploads it once for everyone in `to`; resolves what to send them. */
  const share = async (sender: Person, to: Person[], plain: Uint8Array, name: string) => {
    const encryptedSize = encryptedFileSize(plain.length);
    const link = await client(sender).uploadLink(to.map(idOf), encryptedSize);
    const key = newFileKey();
    const { check } = await uploadEncrypted(link.url, [plain], key, encryptedSize);
    const attachment: FileAttachment = { id: link.fileId, key, check, size: plain.length, name };
    return { attachment, url: link.url };
  };
  /** The file to each receiver, in a message of its own: cheap — the file is not encrypted again. */
  const tell = async (sender: Person, to: Person[], attachment: FileAttachment) => {
    for (const receiver of to) await client(sender).send(idOf(receiver), '', attachment);
  };
  /** Downloads a file and decrypts it; resolves the file, or the refusal. */
  const fetchAndOpen = async (url: string, secrets: { key: string; check: string }) => {
    const res = await fetch(url);
    if (!res.ok) return res.status;
    return open(new Uint8Array(await res.arrayBuffer()), secrets);
  };
  const open = async (encrypted: Uint8Array, secrets: { key: string; check: string }) => {
    const parts: Uint8Array[] = [];
    try {
      await decryptFile([encrypted], secrets, (bytes) => void parts.push(bytes));
      return new Uint8Array(Buffer.concat(parts));
    } catch (error) {
      if (error instanceof FileRejected) return error;
      throw error;
    }
  };
  const same = (a: Uint8Array, b: unknown) => b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b));
  /** What a receiver does with a message carrying a file; resolves the file, or why not. */
  const receive = async (receiver: Person, message: IncomingMessage) => {
    const file = message.file!;
    const link = await client(receiver).downloadLink(file.id);
    const opened = await fetchAndOpen(link.url, file);
    if (opened instanceof Uint8Array) await client(receiver).acknowledgeFile(file.id);
    return opened;
  };
  /** Resolves the error code the server refused with, or undefined if it did not. */
  const refusal = (attempt: Promise<unknown>) =>
    attempt.then(
      () => undefined,
      (error) => {
        if (error instanceof ServerError) return error.code;
        throw error;
      },
    );
  const randomFile = (n: number) => {
    const size = MIN_BYTES + Math.floor(rng.next() * (MAX_BYTES - MIN_BYTES));
    return { plain: new Uint8Array(randomBytes(size)), name: `${rng.pick(NAMES)}-${n}.${rng.pick(EXTENSIONS)}` };
  };

  try {
    // Everyone meets everyone, in person, except two.
    let contacts = 0;
    for (const [i, inviter] of PEOPLE.entries()) {
      for (const invitee of PEOPLE.slice(i + 1)) {
        if (NEVER_MET.includes(inviter.name) && NEVER_MET.includes(invitee.name)) continue;
        const opened = await client(inviter).invite(inviter.initials, roomProximity(ROOM));
        const read = textInvitationCodec.decode(textInvitationCodec.encode(opened.invitation))!;
        const added = new Promise<Contact>((resolve) => nextInvitee.get(inviter.name)!.push(resolve));
        await client(invitee).accept(read, invitee.initials, roomProximity(ROOM));
        await added;
        contacts++;
      }
    }
    log(`\n${PEOPLE.length} people meet in the ${ROOM}: ${contacts} contacts — ${NEVER_MET.join(' and ')} never meet`);

    // Files, between contacts: each encrypted once, uploaded once, its key in a message to
    // each of its receivers. Rosa is away: hers wait.
    const away = byName(AWAY);
    await client(away).close();
    log(`\n${AWAY} goes offline. ${FILES} files, each encrypted once with a key of its own and uploaded once:`);
    let deliveries = 0;
    let intact = 0;
    const waiting: Array<{ attachment: FileAttachment; plain: Uint8Array }> = [];
    for (let n = 1; n <= FILES; n++) {
      const sender = rng.pick(PEOPLE.filter((p) => p !== away));
      const known: Person[] = [];
      for (const p of PEOPLE) if (p !== sender && (await knows(sender, p))) known.push(p);
      // Often to one, sometimes to two or three; the first files reach Rosa, to wait.
      const count = rng.next() < 0.6 ? 1 : rng.next() < 0.5 ? 2 : 3;
      const to = shuffled(known, rng.next).slice(0, count);
      if (n <= 2 && known.includes(away) && !to.includes(away)) to[to.length - 1] = away;
      const { plain, name } = randomFile(n);
      const { attachment } = await share(sender, to, plain, name);
      await tell(sender, to, attachment);

      const got: string[] = [];
      for (const receiver of to) {
        if (receiver === away) {
          waiting.push({ attachment, plain });
          continue;
        }
        deliveries++;
        const message = await inboxes.get(receiver.name)!.next();
        if (same(plain, await receive(receiver, message))) {
          intact++;
          got.push(receiver.name);
        } else {
          throw new NotRefused(`${name} did not reach ${receiver.name} intact`);
        }
      }
      const names: string[] = [];
      for (const receiver of to) names.push(await nameIn(sender, receiver));
      const state =
        (got.length ? `${got.join(', ')} ${got.length === 1 ? 'has' : 'have'} it` : '') +
        (to.includes(away) ? `${got.length ? ' — ' : ''}waiting for ${AWAY}` : '');
      log(`  ${`${sender.name} → ${names.join(', ')}`.padEnd(24)} ${name.padEnd(17)} ${String(plain.length).padStart(6)} bytes: ${state}`);
    }

    // Rosa comes back: connecting fetches her messages, and her files are still there.
    // Matched by file id, not by order: messages sent within one second may come in
    // either order (D15).
    await online(away);
    let waited = 0;
    const expected = new Map(waiting.map((w) => [w.attachment.id, w]));
    for (let i = 0; i < waiting.length; i++) {
      deliveries++;
      const message = await inboxes.get(AWAY)!.next();
      const sent = message.file && expected.get(message.file.id);
      if (!sent || !same(sent.plain, await receive(away, message))) {
        throw new NotRefused(`a file did not wait for ${AWAY} intact`);
      }
      expected.delete(sent.attachment.id);
      intact++;
      waited++;
    }
    log(`${AWAY} comes back: ${waited} file${waited === 1 ? '' : 's'} waited for her — all decrypted intact`);

    // The question of D24, step by step: one file, two receivers.
    const [sharer, first, second] = [byName('nora'), byName('oscar'), byName('priya')];
    log(`\na file shared by ${first.name} and ${second.name}:`);
    const shared = randomFile(FILES + 1);
    const { attachment: sharedFile } = await share(sharer, [first, second], shared.plain, shared.name);
    await tell(sharer, [first, second], sharedFile);
    log(`  ${sharer.name} uploads ${shared.name} once, and sends its key to both`);
    const firstGot = await receive(first, await inboxes.get(first.name)!.next());
    const firstAgain = await refusal(client(first).downloadLink(sharedFile.id));
    if (!same(shared.plain, firstGot) || firstAgain !== 'file_invalid') throw new NotRefused(`${first.name} could download it again`);
    log(`  ${first.name} has it, and says so: asking again for it — ${firstAgain}`);
    const secondsLink = await client(second).downloadLink(sharedFile.id);
    log(`  ${second.name}, still waiting, is given a link: the file stays where it is, for her`);
    const secondGot = await receive(second, await inboxes.get(second.name)!.next());
    const after = await fetch(secondsLink.url);
    if (!same(shared.plain, secondGot) || after.status !== 404) throw new NotRefused('the file outlived its last receiver');
    log(`  ${second.name} has it — the last: it is deleted at once; her link, not yet expired, gives ${after.status}`);
    deliveries += 2;
    intact += 2;

    // What must be refused.
    log('\nwhat is refused:');
    const refused: string[] = [];
    const mustRefuse = (what: string, wasRefused: boolean, how: string) => {
      if (!wasRefused) throw new NotRefused(`${what} was not refused`);
      refused.push(what);
      log(`  ${what}: ${how}`);
    };
    const [sender, receiver, bystander] = [byName('nora'), byName('oscar'), byName('priya')];
    // A file waiting for the receiver, not yet had.
    const pending = randomFile(FILES + 2);
    const { attachment: file, url: uploadUrl } = await share(sender, [receiver], pending.plain, pending.name);
    const pendingLink = (await client(receiver).downloadLink(file.id)).url;
    const encrypted = new Uint8Array(await (await fetch(pendingLink)).arrayBuffer());

    {
      const size = 1000;
      const link = await client(sender).uploadLink(idOf(receiver), size);
      const tooBig = await fetch(link.url, { method: 'PUT', body: new Uint8Array(size + 1) });
      // Refused whichever storage: 413 from the local one, 403 from S3, whose link signs the length.
      const after = await fetch((await client(receiver).downloadLink(link.fileId)).url);
      mustRefuse(
        'more bytes than asked for',
        tooBig.status >= 400 && tooBig.status < 500 && after.status === 404,
        `${sender.name} asks for ${size} bytes and sends ${size + 1} — ${tooBig.status}, nothing stored (${after.status})`,
      );
    }
    {
      const code = await refusal(client(bystander).downloadLink(file.id));
      mustRefuse(
        'someone else’s file',
        code === 'file_invalid',
        `${bystander.name}, a contact of ${sender.name}, asks for the file ${sender.name} sent ${receiver.name} — ${code}`,
      );
    }
    {
      const code = await refusal(client(sender).downloadLink(file.id));
      mustRefuse('one’s own file', code === 'file_invalid', `${sender.name} asks to download what she sent — ${code}: only receivers can`);
    }
    {
      const [a, b] = NEVER_MET.map(byName) as [Person, Person];
      const refusedOnDevice = await client(a)
        .uploadLink(idOf(b), 100)
        .then(
          () => false,
          (error) => error instanceof NotAContact,
        );
      mustRefuse('a stranger', refusedOnDevice, `${a.name} asks for a link to send ${b.name} a file — refused on ${a.name}'s device, they never met`);
    }
    {
      // The expiry, whatever the storage calls it: `expires` here, `X-Amz-Expires` on S3.
      const edited = new URL(uploadUrl);
      const expiry = [...edited.searchParams.keys()].find((name) => /expires/i.test(name))!;
      edited.searchParams.set(expiry, edited.searchParams.get(expiry) + '0');
      const res = await fetch(edited, { method: 'PUT', body: new Uint8Array(encryptedFileSize(pending.plain.length)) });
      mustRefuse('a link edited by hand', res.status === 403, `${sender.name} makes an upload link last ten times longer — ${res.status}`);
    }
    {
      const altered = encrypted.slice();
      altered[Math.floor(altered.length / 2)]! ^= 1;
      mustRefuse(
        'a file altered on the way',
        (await open(altered, file)) instanceof FileRejected,
        `one bit of ${file.name} changed after it was uploaded — ${receiver.name} refuses to decrypt it`,
      );
    }
    {
      // Anyone with the key can seal pieces that open with it — in a group, any member.
      const parts: Uint8Array[] = [];
      await encryptFile([new Uint8Array(randomBytes(file.size))], file.key, (bytes) => void parts.push(bytes));
      const opened = await open(new Uint8Array(Buffer.concat(parts)), file);
      mustRefuse(
        'another file made with the same key',
        // Refused by the check value — not by a piece, which all open with the key.
        opened instanceof FileRejected && opened.message.includes('check value'),
        `someone with ${file.name}'s key makes another file with it — every piece opens, the check value does not match`,
      );
    }
    {
      const opened = await open(encrypted, { key: newFileKey(), check: file.check });
      mustRefuse('the wrong key', opened instanceof FileRejected, `${file.name} with another key — nothing opens`);
    }
    {
      // Last, since it ends a contact: a file waiting for the receiver cannot be had after.
      await client(receiver).removeContact(idOf(sender));
      const code = await refusal(client(receiver).downloadLink(file.id));
      const left = await fetch(pendingLink);
      mustRefuse(
        'a file from a removed contact',
        code === 'file_invalid' && left.status === 404,
        `${receiver.name} removes ${sender.name}, who had sent him a file — ${code}; deleted: his old link gives ${left.status}`,
      );
    }

    log(`\n${FILES + 1} files, ${deliveries} deliveries: ${intact} decrypted intact, ${waited} after waiting; ${refused.length} attempts refused`);
    if (intact !== deliveries) throw new NotRefused(`${deliveries - intact} deliveries were not intact`);

    // Two who are still contacts: one pair was just removed.
    let [a, b] = [PEOPLE[0]!, PEOPLE[1]!];
    search: for (const x of PEOPLE) {
      for (const y of PEOPLE) {
        if (x !== y && (await knows(x, y))) {
          [a, b] = [x, y];
          break search;
        }
      }
    }
    log('\ntry it yourself:');
    log(`  npm run cli -- chat ${b.name} --to ${await nameIn(b, a)}                  # terminal 1: ${b.name} waits`);
    log(`  npm run cli -- send-file ${a.name} --to ${await nameIn(a, b)} ./photo.png   # terminal 2`);
    log(`  (or with ${b.name} offline: the file waits, and comes when the chat is opened)`);
    log(`profiles: ${PEOPLE.map((p) => p.name).join(', ')} — their contacts: npm run cli -- contacts <name>`);

    return { people: PEOPLE, contacts, files: FILES + 1, deliveries, intact, waited, refused };
  } finally {
    await Promise.all([...clients.values()].map((c) => c.close()));
  }
}

// Run as a command, not when a test imports it.
if (process.argv[1]?.endsWith('simulate-file-exchange.ts')) {
  main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
}
