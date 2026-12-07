// What one browser test starts with: a backend of its own, with nothing in it, and as
// many people as it asks for — each a copy of the app in a browser context of its own.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocalServer, type LocalServer } from '../../ws-backend/lambdas/local/server';
import { Browser, type Page } from './browser';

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
    await this.browser.close();
    await this.server.close();
    rmSync(this.filesRoot, { recursive: true, force: true });
  }
}
