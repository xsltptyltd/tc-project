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
  '/usr/local/bin/google-chrome',
  '/usr/local/bin/chromium',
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

/**
 * `TC_E2E_HEADED=1`: Chrome with windows you can see — one per person, side by side — so that a test
 * can be followed. Each action is then followed by a pause (`TC_E2E_SLOW`, milliseconds; 500 by default)
 * and each test ends with a hold (`TC_E2E_HOLD`; 2000), so that what happens can be read.
 */
export const HEADED = process.env.TC_E2E_HEADED === '1' || process.env.TC_E2E_HEADED === 'true';
export const SLOW_MS = HEADED ? Number(process.env.TC_E2E_SLOW ?? 500) : 0;
export const HOLD_MS = HEADED ? Number(process.env.TC_E2E_HOLD ?? 2000) : 0;
/** The width and height of one person's window; the next is placed beside it. */
const WINDOW = { width: Number(process.env.TC_E2E_WINDOW_WIDTH ?? 600), height: Number(process.env.TC_E2E_WINDOW_HEIGHT ?? 1000) };

/** Starts Chrome, headless, with a profile of its own. Resolves the address of its DevTools. */
export async function startChrome(): Promise<{ address: string; stop(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), 'tc-e2e-chrome-'));
  const child: ChildProcess = spawn(
    findChrome(),
    [
      ...(HEADED ? [] : ['--headless=new']),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      `--window-size=${HEADED ? `${WINDOW.width},${WINDOW.height}` : '420,900'}`,
      'about:blank',
    ],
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
  private pages = 0;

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
    if (HEADED) await this.place(targetId as string, this.pages);
    this.pages++;
    const page = new Page(this, sessionId as string);
    await page.start(url);
    return page;
  }

  /** Puts a person's window in its place on the screen: the first at the left, the next beside it. */
  private async place(targetId: string, at: number): Promise<void> {
    const { windowId } = await this.send('Browser.getWindowForTarget', { targetId });
    await this.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'normal', left: at * (WINDOW.width + 8), top: 0, width: WINDOW.width, height: WINDOW.height },
    }).catch(() => {});
    // In front of the terminals and editors around it: a window nobody sees cannot be followed.
    await this.send('Target.activateTarget', { targetId }).catch(() => {});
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
  /** What the page asked "are you sure?" with, in order. */
  readonly dialogs: string[] = [];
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
        this.dialogs.push(String(message.params?.message ?? ''));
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

  /** Until there is no "testId" on the page any more. */
  waitGone(testId: string, ms = 8000): Promise<void> {
    return this.until(`"${testId}" is still on the page`, async () => !(await this.has(testId)), ms);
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

  /**
   * The picture shown in the `nth` `picture` on the page (the last, by default), as a person would judge it: decoded
   * — not a broken image — its real size, whether it is on screen at a size worth looking at, and what is behind it:
   * how many bytes and their SHA-256, to compare with the file that was sent.
   */
  picture(nth = -1): Promise<{ width: number; height: number; shownWidth: number; shownHeight: number; onScreen: boolean; bytes: number; sha256: string }> {
    return this.evaluate(
      `(async () => {
        const all = [...document.querySelectorAll('[data-testid="picture"]')];
        const shown = all.at(${nth});
        if (!shown) throw new Error('no picture on the page');
        const img = shown.querySelector('img') ?? shown;
        const src = img.src ?? getComputedStyle(shown.querySelector('div') ?? shown).backgroundImage.slice(5, -2);
        const buffer = await (await fetch(src)).arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))].map((b) => b.toString(16).padStart(2, '0')).join('');
        const decoded = new Image();
        decoded.src = src;
        await decoded.decode();
        const box = shown.getBoundingClientRect();
        return {
          width: decoded.naturalWidth, height: decoded.naturalHeight,
          shownWidth: Math.round(box.width), shownHeight: Math.round(box.height),
          onScreen: box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= window.innerWidth + 1,
          bytes: buffer.byteLength, sha256: digest,
        };
      })()`,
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
    await this.show(testId);
    await this.evaluate(`${byTestId(testId)}.click()`, userGesture);
    await pause(SLOW_MS);
  }

  /** For a person following the test: what is about to be pressed or filled is outlined for a moment. */
  private async show(testId: string): Promise<void> {
    if (!HEADED) return;
    await this.evaluate(
      `(() => { const e = ${byTestId(testId)}; if (!e) return; const old = e.style.outline; e.style.outline = '3px solid #e8590c'; e.scrollIntoView?.({ block: 'nearest' }); setTimeout(() => { e.style.outline = old; }, 700); })()`,
    ).catch(() => {});
    await pause(Math.min(SLOW_MS, 250));
  }

  /** Says whose page this is: a badge in a corner — only for a person following the test. It stays across reloads. */
  async label(text: string): Promise<void> {
    if (!HEADED) return;
    const script = `(() => { const put = () => { if (document.getElementById('e2e-badge') || !document.body) return;
      const b = document.createElement('div'); b.id = 'e2e-badge'; b.textContent = ${JSON.stringify(text)};
      b.style.cssText = 'position:fixed;right:6px;bottom:6px;z-index:2147483647;background:#e8590c;color:#fff;font:700 14px sans-serif;padding:4px 10px;border-radius:12px;pointer-events:none;opacity:.9';
      document.body.appendChild(b); };
      document.addEventListener('DOMContentLoaded', put); setInterval(put, 500); put(); })();`;
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
    await this.evaluate(script).catch(() => {});
  }

  /** Replaces what a field holds with `text`, as typing would. */
  async fill(testId: string, text: string): Promise<void> {
    await this.waitFor(testId);
    await this.show(testId);
    await this.evaluate(`(() => { const e = ${byTestId(testId)}; e.focus(); e.select(); })()`);
    if (text === '') await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    else await this.send('Input.insertText', { text });
    await pause(SLOW_MS);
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
