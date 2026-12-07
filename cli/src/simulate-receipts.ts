// `npm run simulate-receipts`: five people write to each other and send files through the
// real backend, each in a chat that works as `cli chat` does — and the awkward cases of
// read receipts are played on purpose, one scene after another, each step printed
// (design/DECISIONS.md D26):
//
//   read while both are online · printed but never said to be seen · --with-receipt ·
//   the sender offline when it is read · the receiver offline when it is sent · the
//   sender closing and reopening before it is read · one "> seen" for two senders, and
//   "> seen" again · "> delete" after reading · "> delete" before it arrives · one file
//   to three, each downloading in turn · a file saved but never said to be seen · two
//   reading each other at once · a contact removed while receipts wait for it
//
// Then everyone opens their chat once more, and every message is checked: shown, it had
// exactly one read receipt; not shown, none; a file downloaded and said to be, exactly
// one file receipt per receiver; and nothing at all once the two stopped being contacts.
// Any other count is a PROBLEM, and the run fails.
//
// The story is fixed: no seed. The server needs to be running (npm run dev:server).
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { IncomingMessage, TcClient } from 'tc-client';
import { ChatReceipts } from './chat-receipts';
import { DELETED_LINE, incomingLine, SEEN_COMMAND, savedLine, seenLine } from './commands';
import { receiveFile, sendFile } from './file-transfer';
import type { Profiles } from './profile';
import { Crowd, fail, makeProfiles, prepare, runAsCommand, simulationOptions, type Person } from './simulation';

const PEOPLE: Person[] = [
  { name: 'tara', initials: 'TA' },
  { name: 'uma', initials: 'UM' },
  { name: 'victor', initials: 'VI' },
  { name: 'wendy', initials: 'WE' },
  { name: 'xavier', initials: 'XA' },
];
/** Chats with --with-receipt: what is printed is read, what is saved downloaded, by itself. */
const WITH_RECEIPT = new Set(['victor']);
const ROOM = 'library';
/** How long receipts on their way are waited for, before counting what came. */
const SETTLE_MS = 3000;
/**
 * How long a closed chat is given to be gone for the server too. Until the server has
 * noticed, what is sent to it is handed to the closing connection — delivered, so no
 * longer taken back (D17), and given again on the next fetch. Nothing can tell when that
 * is (D14): the story waits this long instead.
 */
const GONE_MS = 250;

/** A message sent, what became of it, and what came back — by its id. */
export interface Entry {
  n: number;
  from: string;
  to: string;
  id: string;
  /** as the sender's chat shows it: `"text"`, or `[file: name]` */
  what: string;
  file: boolean;
  /** its receiver's chat printed it */
  printed: boolean;
  /** its receiver said it was seen — by "> seen", or by itself with --with-receipt */
  shown: boolean;
  /** its receiver downloaded the file, kept it, and said so */
  had: boolean;
  /** its sender took it back ("> delete") before it was received */
  takenBack: boolean;
  /** why receipts said cannot arrive: the two stopped being contacts first */
  cancelled?: string;
  /** read receipts, and file receipts, its sender's chats were given */
  reads: number;
  downloads: number;
}

/** What each entry must have had: one read receipt if shown, one file receipt if had — unless cancelled. */
export function expected(entry: Entry): { reads: number; downloads: number } {
  if (entry.cancelled) return { reads: 0, downloads: 0 };
  return { reads: entry.shown ? 1 : 0, downloads: entry.had ? 1 : 0 };
}

/**
 * Everything wrong: a count that is not what it must be — and `others`, anything else the
 * run found wrong on the way: a receipt for nothing sent, a chat that said the wrong thing.
 */
export function check(entries: Entry[], others: string[]): string[] {
  const problems = entries.flatMap((entry) => {
    const want = expected(entry);
    const wrong: string[] = [];
    if (entry.takenBack && entry.printed) wrong.push('taken back, yet it arrived');
    if (entry.reads !== want.reads) wrong.push(`${want.reads} read receipt(s) expected, ${entry.reads} came`);
    if (entry.downloads !== want.downloads) wrong.push(`${want.downloads} file receipt(s) expected, ${entry.downloads} came`);
    return wrong.map((w) => `#${entry.n} ${entry.from} → ${entry.to} ${entry.what}: ${w}`);
  });
  return [...problems, ...others];
}

/** The messages of the run, and the receipts that came back for them. */
class Ledger {
  readonly entries: Entry[] = [];
  /** What the run found wrong on the way, beside the counts. */
  readonly others: string[] = [];
  private readonly byId = new Map<string, Entry>();
  private readonly waiting = new Map<string, Array<(entry: Entry) => void>>();

  add(from: Person, to: Person, id: string, what: string, file: boolean): Entry {
    const entry: Entry = {
      n: this.entries.length + 1,
      from: from.name,
      to: to.name,
      id,
      what,
      file,
      printed: false,
      shown: false,
      had: false,
      takenBack: false,
      reads: 0,
      downloads: 0,
    };
    this.entries.push(entry);
    this.byId.set(id, entry);
    for (const resolve of this.waiting.get(id) ?? []) resolve(entry);
    this.waiting.delete(id);
    return entry;
  }

  /** The entry for `id` — once its sender has it: a message can reach its receiver first. */
  entry(id: string): Promise<Entry> {
    const known = this.byId.get(id);
    if (known) return Promise.resolve(known);
    return new Promise((resolve) => this.waiting.set(id, [...(this.waiting.get(id) ?? []), resolve]));
  }

  /** A receipt came to `sender`'s chat, from `reader`, for message `id`. */
  counted(kind: 'reads' | 'downloads', sender: Person, reader: string, id: string): void {
    const entry = this.byId.get(id);
    if (!entry || entry.from !== sender.name || entry.to !== reader) {
      this.others.push(`a ${kind === 'reads' ? 'read' : 'file'} receipt from ${reader} to ${sender.name} for ${id}, which was not theirs`);
      return;
    }
    entry[kind]++;
  }

  /** The two stopped being contacts: what was said between them and not yet collected never will be. */
  cancelBetween(a: string, b: string, why: string): Entry[] {
    const cancelled = this.entries.filter((e) => {
      const between = (e.from === a && e.to === b) || (e.from === b && e.to === a);
      const outstanding = e.reads < expected(e).reads || e.downloads < expected(e).downloads;
      return between && outstanding;
    });
    for (const entry of cancelled) entry.cancelled = why;
    return cancelled;
  }
}

/** The run: its people, their chats, what it prints. */
class Simulation {
  readonly ledger = new Ledger();
  private readonly chats = new Map<string, Chat>();

  constructor(
    readonly crowd: Crowd,
    readonly log: (line: string) => void,
  ) {}

  get profiles(): Profiles {
    return this.crowd.profiles;
  }

  person(name: string): Person {
    return this.crowd.byName(name);
  }

  /** Whose device `id` is. */
  nameOfDevice(id: string): string {
    return this.crowd.people.find((p) => this.crowd.idOf(p) === id)?.name ?? id;
  }

  /** `name`'s chat, open. */
  chat(name: string): Chat {
    const chat = this.chats.get(name);
    if (!chat?.open) throw new Error(`${name}'s chat is not open`);
    return chat;
  }

  /** `npm run cli -- chat <name> --to …`: opens it, and with it what waited on the server. */
  async openChat(name: string): Promise<Chat> {
    const chat = new Chat(this, this.person(name));
    this.chats.set(name, chat);
    await chat.connect();
    return chat;
  }

  isOpen(name: string): boolean {
    return this.chats.get(name)?.open ?? false;
  }

  step(line: string): void {
    this.log(`  ${line}`);
  }

  /**
   * Waits for what is on its way: every receipt that should have come to a chat that is
   * open has come — or SETTLE_MS has passed — and a moment more, for any that should not.
   */
  async settle(): Promise<void> {
    const due = () =>
      this.ledger.entries.some((e) => {
        if (!this.isOpen(e.from)) return false;
        const want = expected(e);
        return e.reads < want.reads || e.downloads < want.downloads;
      });
    for (const chat of this.chats.values()) if (chat.open) await chat.idle();
    const until = Date.now() + SETTLE_MS;
    while (due() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** One person's chat, as `cli chat` has it — its receipts, its printing, its files. */
class Chat {
  open = false;
  private client!: TcClient;
  private receipts!: ChatReceipts;
  // Without --with-receipt: what was printed, and saved, and not yet said to be seen.
  private unseen: Entry[] = [];
  private unsaid: Entry[] = [];
  private receiving = new Set<Promise<void>>();
  private arrivals = new Map<string, () => void>();
  private arrived = new Set<string>();

  constructor(
    private readonly sim: Simulation,
    readonly person: Person,
  ) {}

  private get automatic(): boolean {
    return WITH_RECEIPT.has(this.person.name);
  }

  /** A line printed in this chat. */
  say(line: string): void {
    this.sim.step(`[${this.person.name}] ${line}`);
  }

  async connect(): Promise<void> {
    const { crowd, ledger } = this.sim;
    this.unseen = [];
    this.unsaid = [];
    this.client = await crowd.connect(this.person, (client) => {
      this.receipts = new ChatReceipts(client, (line) => this.say(line), { automatic: this.automatic });
      // Every receipt this chat is given, counted by message — beside what it prints.
      const reader = (id: string) => this.sim.nameOfDevice(id);
      client.onRead((r) => r.messages.forEach((m) => ledger.counted('reads', this.person, reader(r.from), m.id)));
      client.onDownloaded((r) => r.files.forEach((f) => ledger.counted('downloads', this.person, reader(r.from), f.id)));
      client.onMessage((m) => this.received(m));
    });
    // As `cli chat` does: drop whoever removed this person meanwhile (D21).
    await this.client.syncContacts();
    this.open = true;
  }

  private received(message: IncomingMessage): void {
    this.say(incomingLine(message));
    this.receipts.printed(message);
    const work = this.sim.ledger.entry(message.id).then(async (entry) => {
      entry.printed = true;
      if (this.automatic) entry.shown = true;
      else this.unseen.push(entry);
      if (message.file) {
        const dir = join(this.sim.profiles.dir, 'received', this.person.name);
        const { path } = await receiveFile(this.client, message, dir);
        this.say(savedLine(relative(join(this.sim.profiles.dir, '..'), path)));
        this.receipts.saved(message);
        if (this.automatic) entry.had = true;
        else this.unsaid.push(entry);
      }
      this.arrived.add(message.id);
      this.arrivals.get(message.id)?.();
    });
    const done: Promise<void> = work.finally(() => this.receiving.delete(done));
    this.receiving.add(done);
  }

  /** Waits until this chat has printed message `id` — and saved its file, if any. */
  until(entry: Entry): Promise<void> {
    if (this.arrived.has(entry.id)) return Promise.resolve();
    return new Promise((resolve) => this.arrivals.set(entry.id, resolve));
  }

  /** Waits for files still on their way in. */
  async idle(): Promise<void> {
    await Promise.all([...this.receiving]);
  }

  /** A line typed: a message to `to`. */
  async write(to: string, text: string): Promise<Entry> {
    const receiver = this.sim.person(to);
    this.say(text);
    const { messageId } = await this.client.send(this.sim.crowd.idOf(receiver), text);
    this.receipts.sent(messageId, { text });
    this.say('> sent');
    return this.sim.ledger.add(this.person, receiver, messageId, `"${text}"`, false);
  }

  /** `> file <name>`: a file of `bytes` to `to`. */
  async sendFile(to: string, name: string, bytes: number): Promise<Entry> {
    const receiver = this.sim.person(to);
    this.say(`> file ${name}`);
    const path = sampleFile(this.sim.profiles, name, bytes);
    const { attachment, encryptedSize, messageIds } = await sendFile(this.client, [this.sim.crowd.idOf(receiver)], path);
    this.receipts.sent(messageIds[0]!, { file: name });
    this.say(`> sent ${attachment.name}: ${attachment.size} bytes, ${encryptedSize} encrypted`);
    return this.sim.ledger.add(this.person, receiver, messageIds[0]!, `[file: ${name}]`, true);
  }

  /** `> seen`: says what was printed and saved since; checks that it said what it should. */
  async seen(): Promise<void> {
    await this.idle();
    this.say(SEEN_COMMAND);
    const printed = this.unseen.splice(0);
    const saved = this.unsaid.splice(0);
    const told = await this.receipts.seen();
    this.say(seenLine(told));
    // Said only to those still contacts: to anyone else nothing goes.
    const stillKnown = async (e: Entry) => this.sim.crowd.knows(this.person, this.sim.person(e.from));
    let messages = 0;
    let files = 0;
    for (const e of printed) if (await stillKnown(e)) ((e.shown = true), messages++);
    for (const e of saved) if (await stillKnown(e)) ((e.had = true), files++);
    if (told.messages !== messages || told.files !== files) {
      this.sim.ledger.others.push(
        `${this.person.name}'s "> seen" told them ${told.messages} message(s) and ${told.files} file(s), not ${messages} and ${files}`,
      );
    }
  }

  /**
   * `> delete`: takes back what `to` has not received. The server does not answer it
   * (D17); a round trip after it lets it be handled before the story goes on.
   */
  async delete(to: string): Promise<void> {
    for (const e of this.sim.ledger.entries) if (e.from === this.person.name && e.to === to && !e.printed) e.takenBack = true;
    this.client.unsend(this.sim.crowd.idOf(this.sim.person(to)));
    this.say(DELETED_LINE);
    await this.client.syncContacts();
  }

  /** `cli remove`: the two are no longer contacts; what waited between them goes. */
  async remove(other: string): Promise<void> {
    const them = this.sim.person(other);
    this.say(`$ npm run cli -- remove ${this.person.name} ${await this.sim.crowd.nameIn(this.person, them)}`);
    await this.client.removeContact(this.sim.crowd.idOf(them));
  }

  /** ctrl-d: receipts already said go first, as `cli chat` does; what was not said, never. */
  async close(): Promise<void> {
    await this.idle();
    await this.receipts.flush();
    await this.client.close();
    this.open = false;
    this.say('(closes the chat)');
    await new Promise((resolve) => setTimeout(resolve, GONE_MS));
  }
}

/** A file of `bytes` to send, under .tc/simulate-receipts/. */
function sampleFile(profiles: Profiles, name: string, bytes: number): string {
  const dir = join(profiles.dir, 'simulate-receipts');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(Array.from({ length: bytes }, (_, i) => (i * 31 + name.length) % 256)));
  return path;
}

export interface ReceiptsResult {
  people: Person[];
  entries: Entry[];
  problems: string[];
}

/**
 * Makes the five profiles, replacing any of the same names, and plays the scenes through
 * the server at `url`. `log` gets what the command prints.
 */
export async function simulateReceipts({
  url,
  profiles,
  log = () => {},
}: {
  url: string;
  profiles: Profiles;
  log?: (line: string) => void;
}): Promise<ReceiptsResult> {
  makeProfiles(profiles, PEOPLE);
  const crowd = new Crowd(profiles, url, PEOPLE);
  const sim = new Simulation(crowd, log);
  const scene = (title: string) => log(`\n— ${title}`);
  const chat = (name: string) => sim.chat(name);

  try {
    // Everyone meets everyone, in person.
    for (const person of PEOPLE) await crowd.connect(person);
    let met = 0;
    for (const [i, a] of PEOPLE.entries()) for (const b of PEOPLE.slice(i + 1)) (await crowd.meet(a, b, ROOM), met++);
    await crowd.closeAll();
    log(`${PEOPLE.length} people meet in the ${ROOM}: ${met} contacts. Everyone opens a chat;`);
    log(`${[...WITH_RECEIPT].join(', ')} with --with-receipt — what is printed there is read by itself; the others type "${SEEN_COMMAND}".`);
    for (const person of PEOPLE) await sim.openChat(person.name);

    scene('1. read while both are online');
    {
      const m = await chat('tara').write('uma', 'hi uma');
      await chat('uma').until(m);
      await chat('uma').seen();
      await sim.settle();
    }

    scene('2. printed, but never said to be seen: uma closes the chat first');
    {
      const m = await chat('tara').write('uma', 'did you get my letter?');
      await chat('uma').until(m);
      await chat('uma').close();
      sim.step('uma opens her chat again: the message is not given again — it was received');
      await sim.openChat('uma');
      await chat('uma').seen();
      await sim.settle();
    }

    scene('3. --with-receipt: printed is read');
    {
      const m = await chat('uma').write('victor', 'lunch today?');
      await chat('victor').until(m);
      await sim.settle();
    }

    scene('4. the sender is offline when her message is read');
    {
      const m = await chat('wendy').write('tara', 'call me back');
      await chat('tara').until(m);
      await chat('wendy').close();
      await chat('tara').seen();
      sim.step('the receipt waits on the server for wendy, however long');
      await sim.settle();
      await sim.openChat('wendy');
      await sim.settle();
    }

    scene('5. the receiver is offline when the message is sent');
    {
      await chat('xavier').close();
      const m = await chat('tara').write('xavier', 'are you there?');
      sim.step('the message waits on the server for xavier');
      await sim.openChat('xavier');
      await chat('xavier').until(m);
      await chat('xavier').seen();
      await sim.settle();
    }

    scene('6. the sender closes and reopens before it is read: her device’s record recognises it');
    {
      const m = await chat('uma').write('wendy', 'see you at 8');
      await chat('wendy').until(m);
      await chat('uma').close();
      await sim.openChat('uma');
      await chat('wendy').seen();
      await sim.settle();
    }

    scene('7. one "> seen" for two senders, each told of their own — and "> seen" again');
    {
      const a = await chat('tara').write('xavier', 'from tara');
      const b = await chat('uma').write('xavier', 'from uma');
      await chat('xavier').until(a);
      await chat('xavier').until(b);
      await chat('xavier').seen();
      await sim.settle();
      await chat('xavier').seen();
      await sim.settle();
    }

    scene('8. "> delete" after reading cannot take the receipt back');
    {
      const m = await chat('wendy').write('victor', 'the keys are under the mat');
      await chat('wendy').close();
      await chat('victor').until(m);
      await chat('victor').idle();
      sim.step('victor’s receipt waits for wendy; victor types "> delete" to her');
      await chat('victor').delete('wendy');
      await sim.settle();
      await sim.openChat('wendy');
      await sim.settle();
    }

    scene('9. "> delete" before it arrives: never received, never shown, no receipt');
    {
      await chat('xavier').close();
      await chat('uma').write('xavier', 'oops, wrong person');
      await chat('uma').delete('xavier');
      sim.step('xavier stays away: when he is back, in the next scene, it is not there');
    }

    scene('10. one file to three, with send-file while tara’s chat is open: who has it, one by one');
    {
      const tara = sim.person('tara');
      const receivers = ['uma', 'victor', 'xavier'].map((name) => sim.person(name));
      const command = crowd.newClient(tara);
      await command.connect();
      const path = sampleFile(profiles, 'photo.jpg', 30_000);
      sim.step(`[tara] $ npm run cli -- send-file tara --to UM --to VI --to XA photo.jpg`);
      const { messageIds } = await sendFile(command, receivers.map((r) => crowd.idOf(r)), path);
      await command.close();
      const entries = receivers.map((r, i) => sim.ledger.add(tara, r, messageIds[i]!, '[file: photo.jpg]', true));
      await chat('victor').until(entries[1]!);
      await sim.settle();
      await chat('uma').until(entries[0]!);
      await chat('uma').seen();
      await sim.settle();
      sim.step('xavier was offline: the file waits for him');
      await sim.openChat('xavier');
      await chat('xavier').until(entries[2]!);
      await chat('xavier').seen();
      await sim.settle();
    }

    scene('11. a file saved, but never said to be seen: wendy closes the chat first');
    {
      const f = await chat('uma').sendFile('wendy', 'notes.txt', 2_000);
      await chat('wendy').until(f);
      await chat('wendy').close();
      await sim.openChat('wendy');
      await chat('wendy').seen();
      await sim.settle();
    }

    scene('12. two reading each other at once: one receipt each, never a receipt for a receipt');
    {
      const ping = await chat('tara').write('victor', 'ping');
      const pong = await chat('victor').write('tara', 'pong');
      await chat('victor').until(ping);
      await chat('tara').until(pong);
      await chat('tara').seen();
      await sim.settle();
    }

    scene('13. a contact removed while receipts wait for it: nothing goes either way, nothing is printed');
    {
      await chat('xavier').close();
      const plan = await chat('wendy').write('xavier', 'the plan');
      const file = await chat('wendy').sendFile('xavier', 'plan.pdf', 5_000);
      await chat('wendy').close();
      await sim.openChat('xavier');
      await chat('xavier').until(plan);
      await chat('xavier').until(file);
      await chat('xavier').seen();
      sim.step('xavier’s receipts wait for wendy; he writes to her too, and it waits as well');
      await chat('xavier').write('wendy', 'thanks!');
      await chat('xavier').remove('wendy');
      const gone = sim.ledger.cancelBetween('wendy', 'xavier', 'the contact ended before it was collected');
      sim.step(`what waited between them is deleted: the receipts for ${gone.map((e) => e.what).join(' and ')}, and "thanks!"`);
      await sim.openChat('wendy');
      if (await crowd.knows(sim.person('wendy'), sim.person('xavier'))) sim.ledger.others.push('wendy still lists xavier after he removed her');
      sim.step('wendy opens her chat: xavier is gone from her list, quietly, and nothing comes');
      await sim.settle();
    }

    log('\n— everyone opens their chat once more, and what is still on its way comes');
    for (const person of PEOPLE) if (!sim.isOpen(person.name)) await sim.openChat(person.name);
    await sim.settle();

    const problems = check(sim.ledger.entries, sim.ledger.others);
    log('\nevery message, and what came back to its sender:');
    log('   #  from → to         what                          shown  read     file  had  file rcpt');
    for (const e of sim.ledger.entries) {
      const want = expected(e);
      const ok = e.reads === want.reads && e.downloads === want.downloads;
      log(
        `  ${String(e.n).padStart(2)}  ${`${e.from} → ${e.to}`.padEnd(16)} ${e.what.slice(0, 29).padEnd(29)} ` +
          `${(e.shown ? 'yes' : 'no').padEnd(6)} ${`${e.reads}/${want.reads}`.padEnd(8)} ` +
          `${e.file ? `${(e.had ? 'yes' : 'no').padEnd(4)} ${`${e.downloads}/${want.downloads}`.padEnd(9)}` : '-'.padEnd(14)} ` +
          `${ok ? 'ok' : 'PROBLEM'}${e.cancelled ? ` (${e.cancelled})` : ''}`,
      );
    }
    const count = (keep: (e: Entry) => boolean) => sim.ledger.entries.filter(keep).length;
    const shown = count((e) => e.shown && !e.cancelled);
    const had = count((e) => e.had && !e.cancelled);
    const ended = count((e) => !!e.cancelled);
    log(
      `\n${sim.ledger.entries.length} messages: ${shown} shown, each with exactly one read receipt; ` +
        `${had} files had, each with exactly one file receipt; ${ended} whose contact ended first, and ` +
        `${sim.ledger.entries.length - shown - ended} never shown, with none.`,
    );
    log(problems.length === 0 ? 'every receipt is as it must be' : problems.map((p) => `PROBLEM: ${p}`).join('\n'));
    log(`profiles: ${PEOPLE.map((p) => p.name).join(', ')} — try: npm run cli -- chat tara --to UM`);
    return { people: PEOPLE, entries: sim.ledger.entries, problems };
  } finally {
    await crowd.closeAll();
  }
}

async function main(): Promise<void> {
  const { replace } = simulationOptions('simulate-receipts', { seeded: false });
  const { url, profiles } = await prepare('simulate-receipts', PEOPLE, { replace });
  const { problems } = await simulateReceipts({ url, profiles, log: console.log });
  if (problems.length) process.exit(1);
}

runAsCommand('simulate-receipts.ts', main);
