// A websocket server that runs the same core logic as the Lambdas, with everything in
// memory. For development and end-to-end tests; it is not how the backend is deployed.
// Given a directory for files, it also answers file links over plain HTTP on the same
// port — what S3 does on AWS (D22). Or it is given a FileStorage — S3, a local one — and
// the links go there instead (D25).
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { FILE_LINK_TTL_SECONDS, INVITATION_TTL_SECONDS, MESSAGE_TTL_SECONDS, type ServerEvent } from 'tc-protocol';
import { LocalFileStorage } from '../src/adapters/local-file-storage';
import { MemoryStore } from '../src/adapters/memory-store';
import type { FileStorage } from '../src/core/ports';
import { verifyAuthToken } from '../src/core/auth';
import { onConnect, onDisconnect } from '../src/core/connections';
import type { ContactStore, Deps, Store } from '../src/core/ports';
import { onMessage } from '../src/core/router';

export interface LocalServer<S = MemoryStore> {
  port: number;
  url: string;
  store: S;
  /** Where files go, if the server was given somewhere for them. */
  files?: FileStorage;
  close(): Promise<void>;
}

export interface LocalServerOptions<S> {
  /**
   * Where everything is kept: in memory by default. Tests pass the DynamoDB store, talking
   * to a stand-in client, to run the whole system on it.
   */
  store?: S;
  /** How long an unacknowledged message is kept. Default: 24 hours. */
  messageTtlSeconds?: number;
  /** How long an invitation can be accepted. Default: 20 seconds. */
  invitationTtlSeconds?: number;
  /** How long a file link lasts. Default: 2 minutes. A file lasts as long as a message. */
  fileLinkTtlSeconds?: number;
  /**
   * How often expired messages, invitations and files are swept. Default: every second.
   */
  sweepIntervalMs?: number;
  /**
   * The directory files are kept in (TC_FILES). With it, the server answers file links
   * under /files/ on its own port, over HTTP; without it, it has no files, and asking for
   * a link is answered `files_unavailable`.
   */
  filesRoot?: string;
  /**
   * Where the links to those files point, as the devices reach this server (TC_FILES_URL):
   * `http://192.168.1.20:8787` for a phone on the same network. Default: this machine,
   * `http://127.0.0.1:<port>` — right for the CLI, a browser, and an emulator whose port
   * is forwarded, wrong for anything else.
   */
  filesUrl?: string;
  /**
   * Where files go, instead of a directory: an S3FileStorage, on a local S3. Its links
   * point there; this server answers none of them.
   */
  files?: FileStorage;
}

export async function startLocalServer<S extends Store & ContactStore = MemoryStore>(
  port = 0,
  host = '127.0.0.1',
  {
    store: given,
    messageTtlSeconds = MESSAGE_TTL_SECONDS,
    invitationTtlSeconds = INVITATION_TTL_SECONDS,
    fileLinkTtlSeconds = FILE_LINK_TTL_SECONDS,
    sweepIntervalMs = 1000,
    filesRoot,
    filesUrl,
    files: givenFiles,
  }: LocalServerOptions<S> = {},
): Promise<LocalServer<S>> {
  const now = () => Math.floor(Date.now() / 1000);
  const store = given ?? (new MemoryStore(now) as Store & ContactStore as S);
  // Memory needs sweeping; DynamoDB has its TTL (D8).
  const stopSweeping = store instanceof MemoryStore ? store.startSweeping(sweepIntervalMs) : () => {};
  const sockets = new Map<string, WebSocket>();

  const deps: Deps = {
    store,
    now,
    newId: randomUUID,
    messageTtlSeconds,
    contacts: store,
    invitationTtlSeconds,
    fileLinkTtlSeconds,
    transport: {
      async post(connectionId: string, event: ServerEvent): Promise<boolean> {
        const socket = sockets.get(connectionId);
        if (!socket || socket.readyState !== socket.OPEN) return false;
        socket.send(JSON.stringify(event));
        return true;
      },
    },
  };

  // Made once the port is known, since its links carry it; nothing is answered before.
  let files: LocalFileStorage | undefined;
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (files && LocalFileStorage.handles(req.url)) void files.handle(req, res);
    else res.writeHead(426).end();
  };
  const http = createServer(onRequest);
  // An upload sent with "Expect: 100-continue" is then refused on its headers alone, if
  // it is too large, before its body is sent.
  http.on('checkContinue', onRequest);
  const wss = new WebSocketServer({ noServer: true });

  http.on('upgrade', (req, socket, head) => {
    const auth = new URL(req.url ?? '/', 'http://localhost').searchParams.get('auth');
    const result = verifyAuthToken(auth ?? undefined, now());
    if (!result.ok) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const connectionId = randomUUID();
      sockets.set(connectionId, ws);
      const connected = onConnect(deps, connectionId, result.deviceId);
      ws.on('message', (data) => {
        void connected.then(() => onMessage(deps, connectionId, data.toString()));
      });
      ws.on('close', () => {
        sockets.delete(connectionId);
        void connected.then(() => onDisconnect(deps, connectionId));
      });
    });
  });

  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  const actualPort = (http.address() as AddressInfo).port;
  const reachableHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  let stopSweepingFiles = () => {};
  // Given storage is swept by its own rules — on S3, a lifecycle rule.
  if (givenFiles) deps.files = givenFiles;
  else if (filesRoot !== undefined) {
    files = new LocalFileStorage({ root: filesRoot, baseUrl: filesUrl ?? `http://${reachableHost}:${actualPort}`, now });
    deps.files = files;
    // The store forgets expired files on its own; their bytes go here, by age — a file's
    // age, which is a message's: a receiver may be offline that long (D24).
    const timer = setInterval(() => void files!.sweep(messageTtlSeconds).catch(() => {}), sweepIntervalMs);
    timer.unref();
    stopSweepingFiles = () => clearInterval(timer);
  }

  return {
    port: actualPort,
    url: `ws://${reachableHost}:${actualPort}`,
    store,
    files: deps.files,
    async close() {
      stopSweeping();
      stopSweepingFiles();
      for (const socket of sockets.values()) socket.terminate();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
