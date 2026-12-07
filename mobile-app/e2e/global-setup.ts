// Once, before the browser tests: build the app as a web page, serve it, start Chrome.
// Where they are is passed on in the environment.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { startChrome } from './browser';

const APP = join(import.meta.dirname, '..');
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export default async function setup(): Promise<() => Promise<void>> {
  if (!existsSync(join(APP, 'node_modules', 'expo'))) {
    throw new Error('The app is not installed: run `npm install` in mobile-app/ first (it has its own install).');
  }
  const built = mkdtempSync(join(tmpdir(), 'tc-e2e-web-'));
  // The same bundle `npm run app -- --web` serves, built once.
  execFileSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', built], { cwd: APP, stdio: 'pipe' });

  const http = createServer((request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname));
    const file = join(built, path === '/' ? 'index.html' : path);
    if (!file.startsWith(built) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const chrome = await startChrome();

  process.env.TC_E2E_WEB_URL = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`;
  process.env.TC_E2E_CHROME = chrome.address;

  return async () => {
    await chrome.stop();
    // A browser keeps its connections open: close them, or the server never finishes closing.
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    rmSync(built, { recursive: true, force: true });
  };
}
