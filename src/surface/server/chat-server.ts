// The chat server of `hippo connect`: 127.0.0.1 only, one path, and only for a key that connect.json holds now.
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type { ChatProject } from '../../api/recall/chat-recall.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import {
  changeChatConnections,
  chatAppOfKey,
  chatConnectionOf,
  readChatConnections,
  type ChatConnections,
} from '../../host/chat-connections.js';
import { isSharedStore } from '../../host/config-file.js';
import { isInitialized, resolveProjectIdentity } from '../../host/project-identity.js';
import { closeUnlessBodyEnds } from '../http/http-util.js';
import type { RequiredStore } from '../../base/ports/store.js';
import type { McpContextFor, McpHost } from '../mcp/protocol.js';
import { handleMcpRequest } from '../mcp/server.js';
import { readAuthHeader } from './auth.js';
import { noteAdmission } from './body-recheck.js';
import { listenOn } from './boot.js';
import { answerRequest } from './failure-replies.js';
import {
  closeUnused,
  DEFAULT_SHUTDOWN_DRAIN_MS,
  DETACHED_SETTLE_MS,
  drainAndClose,
  setKeepAliveTimeouts,
} from './lifecycle.js';
import { closeToOthers } from './local-key.js';
import { answerMcp } from './mcp-http.js';
import { sendError } from './request.js';
import { createListener } from './tls.js';

const HOST = '127.0.0.1';
const TICK_MS = 1_000;
const FUNNEL_RETRY_MS = 30_000;
// Windows refuses a port of a reserved range with EACCES.
const PORT_TAKEN: ReadonlySet<string> = new Set(['EADDRINUSE', 'EACCES']);
// Every reply names its connect.json, so a command never opens another program's port to the internet.
const ID_HEADER = 'x-hippo-chat-server';
/** Every path of this server, with its one method. */
const PATHS: ReadonlyMap<string, string> = new Map([['/mcp', 'POST']]);

export interface ChatServing<S extends RequiredStore> {
  readonly home: string;
  readonly host: McpHost<S>;
  /** Leads our Funnel to the port of the file; false means that Tailscale gave no answer yet. */
  readonly moveFunnel: (file: ChatConnections) => boolean;
  readonly closeFunnel: (file: ChatConnections) => boolean;
}

export interface ChatServer {
  readonly address: AddressInfo;
  readonly stop: () => Promise<void>;
  /** Resolves once the server has stopped: by `stop`, or because no app is left. */
  readonly ended: Promise<void>;
}

const hasApps = (file: ChatConnections | undefined): file is ChatConnections =>
  file !== undefined && Object.keys(file.apps).length > 0;

/** The one place that says who is asking: the app whose key the request carries. */
function callerOf(req: IncomingMessage, file: ChatConnections | undefined): string | undefined {
  const auth = readAuthHeader(req);
  return file && auth.kind === 'bearer' ? chatAppOfKey(file, auth.token) : undefined;
}

/** Ends a call before its body is read. It does not throw: a log line for each would let a stranger fill the disk. */
function turnAway(req: IncomingMessage, res: ServerResponse, status: number, why: string): void {
  res.once('finish', () => closeUnlessBodyEnds(req));
  sendError(res, status, why);
}

/** The one 401. */
function refuse(req: IncomingMessage, res: ServerResponse): void {
  log.once('chat-server-401', 'warn', 'a call without the key of a connected app was refused');
  turnAway(req, res, 401, 'this address needs the key of a connected app');
}

function fileNow(home: string): ChatConnections | 'unreadable' | undefined {
  try {
    return readChatConnections(home);
  } catch (err) {
    log.once('chat-server-file', 'error', errorMessage(err), errorFields(err));
    return 'unreadable';
  }
}

function pickedProject<S extends RequiredStore>(
  storeDir: string,
  tenantId: string,
  contextFor: McpContextFor<S>,
): ChatProject {
  const folder = path.dirname(storeDir);
  return {
    name: path.basename(folder),
    identity: resolveProjectIdentity(folder),
    open: async () => {
      const gone = !isInitialized(storeDir) || isSharedStore(storeDir);
      if (gone) throw new Error(`${folder} has no store that an app may read`);
      return contextFor(storeDir, tenantId);
    },
  };
}

async function answer<S extends RequiredStore>(
  { home, host }: ChatServing<S>,
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal = AbortSignal.any([]),
): Promise<void> {
  const file = fileNow(home);
  if (file === 'unreadable') return turnAway(req, res, 500, 'the list of apps cannot be read');
  if (file?.id !== undefined) res.setHeader(ID_HEADER, file.id);
  // Compared as sent: a path that needs reading is not one of ours.
  const only = PATHS.get(req.url?.split('?', 1)[0] ?? '');
  if (only === undefined) return turnAway(req, res, 404, 'not found');
  if (req.method !== only) return turnAway(req, res, 405, `use ${only}`);
  const slug = callerOf(req, file);
  const app = chatConnectionOf(file, slug ?? '');
  if (slug === undefined || app === undefined) return refuse(req, res);
  noteAdmission(req, async () => callerOf(req, readChatConnections(home)) === slug);
  const tenantId = app.tenant ?? DEFAULT_TENANT_ID;
  await answerMcp(req, res, (rpc) =>
    host.runFrame(signal, (contextFor) =>
      handleMcpRequest(rpc, {
        ...contextFor(home, tenantId),
        actor: `chat-app:${slug}`,
        role: 'member',
        stdio: undefined,
        hostAdmin: undefined,
        chatApp: {
          slug,
          projects: app.projects.map((dir) => pickedProject(dir, tenantId, contextFor)),
        },
      }),
    ),
  );
}

/** Whether the server that `file` belongs to answers on its port. */
export async function answersAs({ id, port }: ChatConnections): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(3_000);
    const res = await fetch(`http://${HOST}:${port}/mcp`, { signal, redirect: 'manual' });
    return id !== undefined && res.headers.get(ID_HEADER) === id;
  } catch (err) {
    log.debug(`no chat server on port ${port}: ${errorMessage(err)}`, errorFields(err));
    return false;
  }
}

/** Listens on the port of the file, which only one server can. Another program there makes ours move, unless an app
 * hangs on an address of the person's own. Undefined when ours runs already or no app is connected. */
async function takePort(server: Server, home: string): Promise<ChatConnections | undefined> {
  const file = readChatConnections(home);
  if (!hasApps(file)) return undefined;
  try {
    await listenOn(server, file.port, HOST);
    return file;
  } catch (err) {
    if (!PORT_TAKEN.has(errorCode(err) ?? '')) throw err;
    if (await answersAs(file)) return undefined;
    if (file.funnel === undefined && Object.values(file.apps).some(({ keys }) => keys.length > 0)) {
      const text = `Another program took port ${file.port}. Stop it, then run hippo connect <name> again.`;
      throw new Error(text, { cause: err });
    }
  }
  await listenOn(server, 0, HOST);
  const { port } = addressOf(server);
  const move = (old?: ChatConnections) => (old?.port === file.port ? { ...old, port } : old);
  const now = await changeChatConnections(home, move, closeToOthers);
  return now?.port === port ? now : undefined;
}

/** Looks at the file each second: `leave` when no app is left, else our Funnel follows the port of the server. */
function follow<S extends RequiredStore>(
  serving: ChatServing<S>,
  first: ChatConnections,
  leave: () => void,
): NodeJS.Timeout {
  const { home, moveFunnel, closeFunnel } = serving;
  let last = first;
  let nextTry = 0;
  const look = (): void => {
    const file = fileNow(home);
    if (file === 'unreadable') return;
    if (!hasApps(file) || file.port !== first.port) {
      leave();
      if (fileNow(home) === undefined && last.funnel !== undefined) closeFunnel(last);
      return;
    }
    last = file;
    if (file.funnel === undefined || file.funnel === file.port || Date.now() < nextTry) return;
    nextTry = Date.now() + FUNNEL_RETRY_MS;
    if (!moveFunnel(file)) return;
    const moved = (now?: ChatConnections) =>
      now && now.funnel === file.funnel ? { ...now, funnel: file.port } : now;
    changeChatConnections(home, moved, closeToOthers).catch(<E>(err: E) =>
      log.warn(errorMessage(err), errorFields(err)),
    );
  };
  return setInterval(look, TICK_MS);
}

// SAFETY: this server listens on a TCP port only, so its address is an AddressInfo.
const addressOf = (server: Server): AddressInfo => server.address() as AddressInfo;

/** Starts the one chat server of a home store; undefined when it runs already or no app is connected. */
export async function serveChat<S extends RequiredStore>(
  serving: ChatServing<S>,
): Promise<ChatServer | undefined> {
  const inflight = new Set<ServerResponse>();
  const counts = { handlerDeadlines: 0 };
  const server = createListener(undefined, (req, res) => {
    inflight.add(res);
    res.once('close', () => inflight.delete(res));
    const run = ({ signal }: { signal?: AbortSignal }) => answer(serving, req, res, signal);
    answerRequest(req, res, run, { slowWarnMs: undefined, counts });
  });
  setKeepAliveTimeouts(server);
  const file = await takePort(server, serving.home);
  if (file === undefined) {
    await closeUnused(server);
    return undefined;
  }
  let end = (): void => {};
  const ended = new Promise<void>((resolve) => (end = resolve));
  const stop = (): Promise<void> => {
    clearInterval(timer);
    // The listener closes in this same step, so no command hears a yes from a server that leaves.
    if (server.listening) {
      drainAndClose(server, inflight, DEFAULT_SHUTDOWN_DRAIN_MS)
        .then(() => serving.host.settle(DETACHED_SETTLE_MS))
        .then(end, end);
    }
    return ended;
  };
  const timer = follow(serving, file, () => void stop());
  return { address: addressOf(server), stop, ended };
}
