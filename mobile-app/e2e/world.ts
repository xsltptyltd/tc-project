// What one browser test starts with: a backend of its own, with nothing in it, and as
// many people as it asks for — each a copy of the app in a browser context of its own.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { createAuthToken, encryptFor, init, type Identity } from 'tc-crypto';
import type { Payload } from 'tc-protocol';
import { Browser, HOLD_MS, type Page } from './browser';

/** Where the screens of a failed test are saved. */
const FAILURES = join(import.meta.dirname, 'failures');

/** One person, and their copy of the app. The page itself is `page`. */
export class Person {
  constructor(
    readonly initials: string,
    readonly page: Page,
    private readonly serverUrl: string,
  ) {}

  /** The first start: the app asks for initials; then it is pointed at this test's backend. */
  async setUp(): Promise<void> {
    await this.page.waitFor('initials');
    await this.page.fill('server-url', this.serverUrl);
    await this.page.fill('initials', this.initials);
    await this.page.click('back');
  }

  async connect(): Promise<void> {
    await this.page.click('connect');
    await this.page.waitTextOf('status', 'online');
  }

  async disconnect(): Promise<void> {
    await this.page.click('connect');
    await this.page.waitTextOf('status', 'offline');
  }

  /** Chooses, in the drawer, who the next message goes to. */
  async writeTo(name: string): Promise<void> {
    await this.page.click('target');
    await this.page.click(`target-${name}`);
    await this.page.waitTextOf('target', `To: ${name}`);
  }

  async say(text: string): Promise<void> {
    await this.page.fill('draft', text);
    await this.page.click('send');
  }

  /** The groups screen, from wherever (design/DECISIONS.md D28). */
  async openGroups(): Promise<void> {
    await this.toThread();
    await this.page.click('groups');
    await this.page.waitFor('new-group');
  }

  /** Proposes a group to `names`: ends on the groups screen, with the group pending. */
  async proposeGroup(...names: string[]): Promise<void> {
    await this.openGroups();
    await this.page.click('new-group');
    for (const name of names) await this.page.click(`pick-${name}`);
    await this.page.click('create-group');
    // Back on the groups screen. (The notice may already have given way to the first answer.)
    await this.page.waitFor('new-group');
  }

  /** Says yes to the invitation to the group this person calls `group`. */
  async joinGroup(group: string): Promise<void> {
    await this.openGroups();
    await this.page.click(`join-${group}`);
    // Answered once the button is gone. (Not by the notice: when this is the last to join, "the group is
    // created" takes its place at once.)
    await this.page.waitGone(`join-${group}`);
  }

  /** Chooses, in the drawer, a group as who the next message goes to. */
  async writeToGroup(group: string): Promise<void> {
    await this.page.click('target');
    await this.page.click(`target-group-${group}`);
    await this.page.waitTextOf('target', `To: ${group}`);
  }

  /** From the thread to one group's screen. */
  async openGroup(group: string): Promise<void> {
    await this.openGroups();
    await this.page.click(`group-${group}`);
    await this.page.waitFor('group-members');
  }

  /** This device's identity, as the page keeps it — only a browser, for development, has it in reach. */
  async identity(): Promise<Identity> {
    return JSON.parse(await this.page.evaluate<string>(`localStorage.getItem('tc.identity')`)) as Identity;
  }

  /** From the thread to one contact's screen. */
  async openContact(name: string): Promise<void> {
    await this.page.click('people');
    await this.page.click(`contact-${name}`);
  }

  /** Back to the thread, from wherever. */
  async toThread(): Promise<void> {
    while (await this.page.has('back')) await this.page.click('back');
    await this.page.waitFor('target');
  }

  /** The app closed and opened again, and connected. */
  async restart(): Promise<void> {
    await this.page.reload();
    await this.page.waitFor('connect');
    await this.connect();
  }
}

export class World {
  private readonly people: Person[] = [];

  private constructor(
    readonly server: LocalServer,
    /** The folder the backend keeps files in. */
    readonly filesRoot: string,
    private readonly browser: Browser,
  ) {}

  static async start(): Promise<World> {
    const { TC_E2E_WEB_URL, TC_E2E_CHROME } = process.env;
    if (!TC_E2E_WEB_URL || !TC_E2E_CHROME) throw new Error('run these with `npm run test:e2e`');
    const filesRoot = mkdtempSync(join(tmpdir(), 'tc-e2e-files-'));
    const server = await startLocalServer(0, '127.0.0.1', { filesRoot, invitationTtlSeconds: 60 });
    return new World(server, filesRoot, await Browser.connect(TC_E2E_CHROME));
  }

  /** A copy of the app nobody has set up yet. */
  browserPage(): Promise<Page> {
    return this.browser.newPage(process.env.TC_E2E_WEB_URL!);
  }

  /** Someone new, initials set, connected. */
  async person(initials: string): Promise<Person> {
    const person = new Person(initials, await this.browser.newPage(process.env.TC_E2E_WEB_URL!), this.server.url);
    this.people.push(person);
    await person.page.label(initials); // whose window it is, for a person following the test
    await person.setUp();
    await person.connect();
    return person;
  }

  /** The two add each other: `a` shows a code, `b` uses it. Both end on the thread. */
  async meet(a: Person, b: Person): Promise<void> {
    await a.page.click('people');
    await a.page.click('add-someone');
    await a.page.click('show-code');
    const code = (await a.page.textOf('my-code')).trim();
    await b.page.click('people');
    await b.page.click('add-someone');
    await b.page.fill('their-code', code);
    await b.page.click('accept-code');
    await b.page.waitTextOf('notice', `Added ${a.initials}`);
    await a.page.waitTextOf('notice', `Added ${b.initials}`);
  }

  /**
   * Three people — AZ, BB and CD — who have all met, and a group of the three: proposed by AZ, joined by the
   * others and created for each, all on the thread. Each names it `AZ - BB - CD`.
   */
  async group3(): Promise<{ alice: Person; bob: Person; carol: Person; group: string }> {
    const group = 'AZ - BB - CD';
    const alice = await this.person('AZ');
    const bob = await this.person('BB');
    const carol = await this.person('CD');
    await this.meetAll(alice, bob, carol);
    await alice.proposeGroup('BB', 'CD');
    await bob.joinGroup(group);
    await carol.joinGroup(group);
    await alice.page.waitTextOf('notice', 'is created');
    for (const person of [alice, bob, carol]) {
      await person.openGroups();
      await person.page.waitFor(`group-${group}`);
      await person.toThread();
    }
    return { alice, bob, carol, group };
  }

  /** Everyone meets everyone, one pair at a time: the clique a group needs. */
  async meetAll(...people: Person[]): Promise<void> {
    for (const [at, a] of people.entries()) for (const b of people.slice(at + 1)) await this.meet(a, b);
  }

  /**
   * What a dishonest person's device could send: `payload`, encrypted from `from` to `to` with
   * `from`'s own key, taken from its page. A creator who gives each invitee a list of its own.
   */
  async forge(from: Person, to: Person, payload: Payload): Promise<void> {
    await init();
    const [sender, receiver] = [await from.identity(), await to.identity()];
    const socket = new WebSocket(`${this.server.url}/?auth=${createAuthToken(sender, Math.floor(Date.now() / 1000))}`);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('could not connect'));
    });
    const answered = new Promise<void>((resolve) => {
      socket.onmessage = (event) => String(event.data).includes('"sent"') && resolve();
    });
    socket.send(JSON.stringify({ action: 'send', to: receiver.deviceId, ciphertext: encryptFor(sender, receiver.deviceId, payload) }));
    await answered;
    socket.close();
  }

  /** The files the backend holds now, whatever they are called. */
  storedFiles(): string[] {
    return readdirSync(this.filesRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => join(entry.parentPath, entry.name));
  }

  /** Saves what each person's screen shows, for a test that failed. */
  async screenshots(test: string): Promise<void> {
    mkdirSync(FAILURES, { recursive: true });
    const name = test.replace(/[^a-z0-9]+/gi, '-').slice(0, 80);
    for (const person of this.people) {
      await person.page.screenshot(join(FAILURES, `${name}-${person.initials}.png`)).catch(() => {});
    }
  }

  async end(): Promise<void> {
    // Followed by eye: what the test ended on stays on screen a moment.
    if (HOLD_MS > 0) await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    await this.browser.close();
    await this.server.close();
    rmSync(this.filesRoot, { recursive: true, force: true });
  }
}
