// A headless Chrome, driven over its DevTools protocol with what Node has built in: no
// browser-automation package to install. Each person in a test gets a browser context
// of their own — separate storage, so a separate identity — and one page in it.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findChrome(): string {
  const given = process.env.CHROME_PATH;
  const found = given ?? CHROME_CANDIDATES.find((path) => existsSync(path));
  if (!found || !existsSync(found)) {
    throw new Error('No Chrome or Chromium found. Set CHROME_PATH to its executable.');
  }
  return found;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Starts Chrome, headless, with a profile of its own. Resolves the address of its DevTools. */
export async function startChrome(): Promise<{ address: string; stop(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), 'tc-e2e-chrome-'));
  const child: ChildProcess = spawn(
    findChrome(),
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--window-size=420,900', 'about:blank'],
    { stdio: 'ignore' },
  );
  const stop = async () => {
    // Chrome writes to its profile until it is gone: wait for that before deleting it.
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await Promise.race([gone, pause(5000)]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  // Chrome writes the port it chose, then the browser's own path, in this file.
  const portFile = join(profile, 'DevToolsActivePort');
  for (let waited = 0; waited < 15_000; waited += 100) {
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, 'utf8').split('\n');
      if (port && path) return { address: `ws://127.0.0.1:${port}${path}`, stop };
    }
    await pause(100);
  }
  await stop();
  throw new Error('Chrome did not start');
}

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: unknown;
}

/** One connection to the browser; pages are sessions on it. */
export class Browser {
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve(result: Record<string, unknown>): void; reject(error: Error): void }>();
  private readonly listeners = new Map<string, ((message: Message) => void)[]>();
  private readonly contexts: string[] = [];

  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as Message;
      if (message.id !== undefined && this.waiting.has(message.id)) {
        const { resolve, reject } = this.waiting.get(message.id)!;
        this.waiting.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result ?? {});
      } else if (message.method && message.sessionId) {
        for (const listener of this.listeners.get(message.sessionId) ?? []) listener(message);
      }
    };
  }

  static async connect(address: string): Promise<Browser> {
    const socket = new WebSocket(address);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error(`cannot reach Chrome at ${address}`));
    });
    return new Browser(socket);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.waiting.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  on(sessionId: string, listener: (message: Message) => void): void {
    this.listeners.set(sessionId, [...(this.listeners.get(sessionId) ?? []), listener]);
  }

  /** A page at `url`, in a browser context of its own: nothing shared with any other page. */
  async newPage(url: string): Promise<Page> {
    const { browserContextId } = await this.send('Target.createBrowserContext');
    this.contexts.push(browserContextId as string);
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId, newWindow: true });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId as string);
    await page.start(url);
    return page;
  }

  /** Closes every page opened here, and the connection. Chrome itself keeps running. */
  async close(): Promise<void> {
    for (const browserContextId of this.contexts) {
      await this.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
    this.socket.close();
  }
}

const byTestId = (testId: string) => `document.querySelector('[data-testid=${JSON.stringify(testId)}]')`;

export class Page {
  /** What the page logged, and what it threw. */
  readonly logs: string[] = [];
  private acceptingDialogs = false;

  constructor(
    private readonly browser: Browser,
    private readonly sessionId: string,
  ) {}

  private send(method: string, params: Record<string, unknown> = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  async start(url: string): Promise<void> {
    this.browser.on(this.sessionId, (message) => {
      if (message.method === 'Runtime.consoleAPICalled') {
        const args = (message.params?.args ?? []) as { value?: unknown; description?: string }[];
        this.logs.push(args.map((a) => String(a.value ?? a.description)).join(' '));
      }
      if (message.method === 'Runtime.exceptionThrown') this.logs.push(`EXCEPTION ${JSON.stringify(message.params).slice(0, 400)}`);
      if (message.method === 'Page.javascriptDialogOpening') {
        void this.send('Page.handleJavaScriptDialog', { accept: this.acceptingDialogs });
      }
    });
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('DOM.enable');
    // Every page believes it is the one in front: the app reads messages only then.
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.send('Page.navigate', { url });
  }

  async evaluate<T = unknown>(expression: string, userGesture = false): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
    const details = result.exceptionDetails as { exception?: { description?: string } } | undefined;
    if (details) throw new Error(details.exception?.description ?? 'evaluate failed');
    return (result.result as { value: T }).value;
  }

  /** Everything the page shows, as text. */
  text(): Promise<string> {
    return this.evaluate<string>('document.body.innerText');
  }

  has(testId: string): Promise<boolean> {
    return this.evaluate<boolean>(`!!${byTestId(testId)}`);
  }

  count(testId: string): Promise<number> {
    return this.evaluate<number>(`document.querySelectorAll('[data-testid=${JSON.stringify(testId)}]').length`);
  }

  private async until(what: string, check: () => Promise<boolean>, ms: number): Promise<void> {
    for (let waited = 0; waited <= ms; waited += 100) {
      if (await check()) return;
      await pause(100);
    }
    throw new Error(`${what}, after ${ms} ms. The page says:\n${await this.text()}\nIt logged: ${this.logs.slice(-5).join(' | ')}`);
  }

  waitFor(testId: string, ms = 8000): Promise<void> {
    return this.until(`no "${testId}" on the page`, () => this.has(testId), ms);
  }

  waitText(needle: string, ms = 8000): Promise<void> {
    return this.until(`"${needle}" never shown`, async () => (await this.text()).includes(needle), ms);
  }

  waitNoText(needle: string, ms = 8000): Promise<void> {
    return this.until(`"${needle}" still shown`, async () => !(await this.text()).includes(needle), ms);
  }

  async textOf(testId: string): Promise<string> {
    await this.waitFor(testId);
    return this.evaluate<string>(`(${byTestId(testId)}.value ?? ${byTestId(testId)}.innerText)`);
  }

  waitTextOf(testId: string, needle: string, ms = 8000): Promise<void> {
    return this.until(
      `"${testId}" never said "${needle}"`,
      async () => (await this.has(testId)) && (await this.textOf(testId)).includes(needle),
      ms,
    );
  }

  /** Whether a button or a field can be used. */
  async enabled(testId: string): Promise<boolean> {
    await this.waitFor(testId);
    return this.evaluate<boolean>(
      `(() => { const e = ${byTestId(testId)}; return !(e.disabled || e.readOnly || e.getAttribute('aria-disabled') === 'true'); })()`,
    );
  }

  async click(testId: string, userGesture = false): Promise<void> {
    await this.waitFor(testId);
    await this.evaluate(`${byTestId(testId)}.click()`, userGesture);
  }

  /** Replaces what a field holds with `text`, as typing would. */
  async fill(testId: string, text: string): Promise<void> {
    await this.waitFor(testId);
    await this.evaluate(`(() => { const e = ${byTestId(testId)}; e.focus(); e.select(); })()`);
    if (text === '') await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    else await this.send('Input.insertText', { text });
  }

  /** Clicks something that opens a file dialog, and chooses `path` in it. */
  async choose(testId: string, path: string): Promise<void> {
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const opened = new Promise<number>((resolve) =>
      this.browser.on(this.sessionId, (message) => {
        if (message.method === 'Page.fileChooserOpened') resolve(message.params?.backendNodeId as number);
      }),
    );
    await this.click(testId, true);
    await this.send('DOM.setFileInputFiles', { files: [path], backendNodeId: await opened });
  }

  /** From now on, "are you sure?" is answered yes. Until then it is answered no. */
  acceptDialogs(): void {
    this.acceptingDialogs = true;
  }

  /** The app closed and opened again: what it kept in memory is gone, what it stored is not. */
  async reload(): Promise<void> {
    await this.send('Page.reload');
    await pause(300);
  }

  async screenshot(path: string): Promise<void> {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(data as string, 'base64'));
  }
}
