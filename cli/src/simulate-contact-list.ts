// `npm run simulate-contact-list`: twenty people meet each other at random, through the real
// backend, so there are contact lists worth looking at (design/DECISIONS.md D13, D18).
//
// Everything goes the way it does by hand: each person is a profile in .tc/ with its
// initials, connected to the dev server; every contact is an invitation shown in a room
// and accepted from the same room, with the code passed as text. Some invitations are
// ignored, and some codes are tried from the wrong room and refused. Initials are chosen
// to collide — three ABs, three BBs, three JSs — so lists get numbered labels (BB2), and
// people then give some contacts aliases. Afterwards, look at any list:
//
//   npm run cli -- contacts alice
//
// The random choices come from a seed, printed at the start: `-- --seed <n>` makes the
// same network again. The server needs to be running (npm run dev:server), and keeps the
// contacts in memory: restart it, and it no longer has them — the lists stay (D21), but
// nothing can be sent until this is run again.
import { AliasRefused, ContactList, ServerError, type Contact } from 'tc-client';
import { contactLines } from './listing';
import type { Profiles } from './profile';
import { random } from './random';
import { roomProximity } from './room';
import { Crowd, makeProfiles, prepare, runAsCommand, simulationOptions, type Person } from './simulation';

export type { Person } from './simulation';

// Initials that collide, as real ones do.
const PEOPLE: Person[] = [
  { name: 'alice', initials: 'AB' }, // Alice Brown
  { name: 'adam', initials: 'AB' }, // Adam Baker
  { name: 'amelia', initials: 'AB' }, // Amelia Bell
  { name: 'bob', initials: 'BB' }, // Bob Baker
  { name: 'betty', initials: 'BB' }, // Betty Brown
  { name: 'ben', initials: 'BB' }, // Ben Black
  { name: 'charlie', initials: 'CD' }, // Charlie Davis
  { name: 'chloe', initials: 'CD' }, // Chloe Dunn
  { name: 'david', initials: 'DM' }, // David Miller
  { name: 'emma', initials: 'EW' }, // Emma Wilson
  { name: 'frank', initials: 'FW' }, // Frank White
  { name: 'grace', initials: 'GH' }, // Grace Hall
  { name: 'jane', initials: 'JS' }, // Jane Smith
  { name: 'john', initials: 'JS' }, // John Smith
  { name: 'jack', initials: 'JS' }, // Jack Stone
  { name: 'jean', initials: 'JPS' }, // Jean-Pierre Stone
  { name: 'lucy', initials: 'LK' }, // Lucy King
  { name: 'max', initials: 'M' }, // just "M"
  { name: 'mia', initials: 'M' }, // just "M" too
  { name: 'olivia', initials: 'OKAY' }, // Olivia Kate Anne Young
];
const ROOMS = ['kitchen', 'garden', 'office', 'café', 'library', 'gym'];
const ALIASES = [
  'Sam', 'Mom', 'Dad', 'Coach', 'Neighbour', 'Boss', 'Doc', 'Bestie', 'Tennis partner',
  'Book club', 'Landlord', 'Uncle Joe', 'Sis', 'Bro', 'Teacher', 'Dentist', 'Plumber',
  'Jo from work', 'Gran', 'Piano', 'Babysitter', '🎸 band',
];
/** Contacts to make: about six each. */
const TARGET_CONTACTS = 60;
const MAX_ATTEMPTS = 200;

export interface SimulationResult {
  people: Person[];
  made: number;
  ignored: number;
  wrongRoom: number;
  aliased: number;
  oneSided: number;
  forged: number;
}

async function main(): Promise<void> {
  const { seed, replace } = simulationOptions('simulate-contact-list');
  const { url, profiles } = await prepare('simulate-contact-list', PEOPLE, { replace });
  console.log(`seed ${seed} — the same network again: npm run simulate-contact-list -- --seed ${seed}`);
  const result = await simulate({ url, profiles, seed, log: console.log });
  if (result.oneSided || result.forged) process.exit(1);
}

/**
 * Makes the twenty profiles, replacing any of the same names, and has them meet through
 * the server at `url`. `log` gets what `npm run simulate-contact-list` prints.
 */
export async function simulate({
  url,
  profiles,
  seed,
  log = () => {},
}: {
  url: string;
  profiles: Profiles;
  seed: number;
  log?: (line: string) => void;
}): Promise<SimulationResult> {
  const rng = random(seed);
  makeProfiles(profiles, PEOPLE);

  // Everyone online, each with their own contact book — their profile file.
  const crowd = new Crowd(profiles, url, PEOPLE);
  let forged = 0;
  for (const person of PEOPLE) await crowd.connect(person, (client) => client.onForgedInvitee(() => forged++));
  const book = (person: Person) => new ContactList(profiles.contactBook(person.name));
  const idOf = (person: Person) => crowd.idOf(person);

  // Some people get out more than others.
  const sociable = new Map(PEOPLE.map((p) => [p.name, 0.15 + rng.next()]));
  let made = 0;
  let ignored = 0;
  let wrongRoom = 0;
  log(`\n${PEOPLE.length} people meet, in ${ROOMS.length} rooms:`);
  for (let attempt = 0; attempt < MAX_ATTEMPTS && made < TARGET_CONTACTS; attempt++) {
    const inviter = rng.weighted(PEOPLE, (p) => sociable.get(p.name)!);
    const known = new Set((await book(inviter).list()).map((c) => c.deviceId));
    const strangers = PEOPLE.filter((p) => p !== inviter && !known.has(idOf(p)));
    if (strangers.length === 0) continue;
    const invitee = rng.weighted(strangers, (p) => sociable.get(p.name)!);
    const room = rng.pick(ROOMS);
    const who = `${inviter.name} (${inviter.initials}) → ${invitee.name} (${invitee.initials})`;

    // What the inviter's screen shows, read by the other person.
    const { opened, code } = await crowd.showCode(inviter, room);
    const roll = rng.next();

    if (roll < 0.12) {
      opened.close();
      ignored++;
      log(`  ${who}, ${room}: nobody accepts the code`);
      continue;
    }
    if (roll < 0.24) {
      const elsewhere = rng.pick(ROOMS.filter((r) => r !== room));
      const refused = await crowd
        .client(invitee)
        .accept(code, invitee.initials, roomProximity(elsewhere))
        .then(() => false, (error) => error instanceof ServerError && error.code === 'invitation_invalid');
      if (!refused) throw new Error(`a code accepted from the wrong room was not refused (${who})`);
      opened.close();
      wrongRoom++;
      log(`  ${who}: code shown in the ${room}, tried from the ${elsewhere} — refused`);
      continue;
    }

    const { asInviter, asInvitee } = await crowd.accept(inviter, invitee, code, room);
    made++;
    const labels = `${inviter.name} lists ${asInviter.label}, ${invitee.name} lists ${asInvitee.label}`;
    log(`  ${who}, ${room}: contacts — ${labels}`);
  }

  // People give some contacts a name of their own: more often the numbered ones.
  let aliased = 0;
  for (const person of PEOPLE) {
    const list = book(person);
    for (const contact of await list.list()) {
      if (rng.next() >= (/\d/.test(contact.label) ? 0.5 : 0.2)) continue;
      for (let tries = 0; tries < 5; tries++) {
        try {
          await list.setAlias(contact.deviceId, rng.pick(ALIASES));
          aliased++;
          break;
        } catch (error) {
          if (!(error instanceof AliasRefused)) throw error; // already used in this list
        }
      }
    }
  }

  // Every contact is on both sides.
  const byId = new Map(PEOPLE.map((p) => [idOf(p), p]));
  let oneSided = 0;
  for (const person of PEOPLE) {
    for (const contact of await book(person).list()) {
      const other = byId.get(contact.deviceId)!;
      if (!(await book(other).get(idOf(person)))) oneSided++;
    }
  }

  log(`\n${made} contacts made, ${ignored} codes ignored, ${wrongRoom} refused from the wrong room, ${aliased} aliases given`);
  log(oneSided === 0 && forged === 0 ? 'every contact is on both sides' : `PROBLEM: ${oneSided} one-sided, ${forged} forged`);

  log('\nwho knows how many:');
  const lists = new Map<Person, Contact[]>();
  for (const person of PEOPLE) lists.set(person, await book(person).list());
  for (const person of PEOPLE) {
    const contacts = lists.get(person)!;
    const numbered = contacts.filter((c) => /\d/.test(c.label)).length;
    const aliases = contacts.filter((c) => c.alias).length;
    log(
      `  ${person.name.padEnd(8)} ${person.initials.padEnd(5)} ${String(contacts.length).padStart(2)} ` +
        `contact${contacts.length === 1 ? '' : 's'}` +
        `${numbered ? `, ${numbered} numbered` : ''}${aliases ? `, ${aliases} aliased` : ''}`,
    );
  }

  // The list with the most going on.
  const interesting = (contacts: Contact[]) =>
    contacts.filter((c) => /\d/.test(c.label)).length * 2 + contacts.filter((c) => c.alias).length + contacts.length / 10;
  const [showcase] = [...lists.entries()].sort((a, b) => interesting(b[1]) - interesting(a[1]))[0]!;
  log(`\nfor example, ${showcase.name}'s list (npm run cli -- contacts ${showcase.name}):`);
  for (const line of contactLines(lists.get(showcase)!)) log(`  ${line}`);
  log(`\nlists of the others: npm run cli -- contacts <name>, for ${PEOPLE.map((p) => p.name).join(', ')}`);

  await crowd.closeAll();
  return { people: PEOPLE, made, ignored, wrongRoom, aliased, oneSided, forged };
}

runAsCommand('simulate-contact-list.ts', main);
