import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorFields, log } from '../../base/util/log.js';
import { type JsonValue, isJsonNumber, isJsonObject, isJsonString } from '../../base/util/json.js';
import { sharedId } from '../../base/scope/project-identity.js';
import { findHippoStoreDir, resolveProjectIdentity } from '../../host/project-identity.js';
import { isFile, realpathOrResolve } from '../../host/real-path.js';
import type { McpRequest } from './json-rpc.js';
import { requestCapabilities, requestVersion } from './modern.js';

const ROOTS_WAIT_MS = 2000;

export interface RootsListRequest {
  jsonrpc: '2.0';
  id: string;
  method: 'roots/list';
}

type RootPaths = readonly string[] | undefined;

type RootsChoice =
  /** No root has a store; `cwd` is a root of the client's one project, which still decides what it reads. */
  | { readonly kind: 'none'; readonly cwd?: string }
  | { readonly kind: 'ask' }
  | { readonly kind: 'one'; readonly storeDir: string; readonly cwd: string }
  | { readonly kind: 'many'; readonly projects: readonly string[] };

export const NO_ROOTS_CHOICE: RootsChoice = { kind: 'none' };

/** Asks a client of the newest MCP version for its roots: it calls again with `inputResponses.roots`. */
export const ASK_FOR_ROOTS = {
  resultType: 'input_required',
  inputRequests: { roots: { method: 'roots/list' } },
};

export function severalProjectsText(projects: readonly string[]): string {
  const named = `${projects.length} projects: ${projects.join(', ')}`;
  const advice = 'hippo cannot tell which one this call is for. Open one project per window.';
  return `The client's roots name ${named}. ${advice}`;
}

interface RootStore {
  readonly folder: string;
  readonly dir: string;
}

function holderOf(store: string, pairs: readonly RootStore[]): RootStore {
  const holder = path.dirname(store);
  return pairs.find(({ folder }) => realpathOrResolve(folder) === holder) ?? pairs[0];
}

interface PendingRequest {
  id: string;
  answer: Promise<RootPaths>;
  settle: (paths: RootPaths) => void;
}

export function isResponseFrame(frame: JsonValue): boolean {
  return (
    isJsonObject(frame) &&
    frame.method === undefined &&
    (isJsonString(frame.id) || isJsonNumber(frame.id)) &&
    (frame.result !== undefined || frame.error !== undefined)
  );
}

function localPath(uri: string): string | undefined {
  try {
    return fileURLToPath(uri);
  } catch (err) {
    log.debug('mcp: skipped a root that is not a local file path', errorFields(err));
    return undefined;
  }
}

function declaresRoots(capabilities: JsonValue | undefined): boolean {
  return isJsonObject(capabilities) && isJsonObject(capabilities.roots);
}

function pathsOf(result: JsonValue | undefined): readonly string[] {
  const roots = isJsonObject(result) ? result.roots : undefined;
  if (!Array.isArray(roots)) return [];
  return roots.flatMap((root) => {
    const uri = isJsonObject(root) ? root.uri : undefined;
    const local = isJsonString(uri) ? localPath(uri) : undefined;
    return local === undefined ? [] : [local];
  });
}

const folderOf = (root: string): string => (isFile(root) ? path.dirname(root) : root);

/** The project of roots that have no store. A folder outside any project names none. */
function projectOf(paths: readonly string[]): RootsChoice {
  if (paths.length === 0) return NO_ROOTS_CHOICE;
  const found = paths.map(folderOf).map((cwd) => ({ cwd, project: resolveProjectIdentity(cwd) }));
  const byId = new Map(found.map((root) => [sharedId(root.project), root]));
  byId.delete('');
  const named = [...byId.values()];
  if (named.length > 1) return { kind: 'many', projects: named.map((r) => r.project.root) };
  return { kind: 'none', cwd: (named[0] ?? found[0]).cwd };
}

function storeOf(paths: readonly string[]): RootsChoice {
  const reaching = new Map<string, RootStore[]>();
  for (const root of paths) {
    const dir = findHippoStoreDir(root);
    if (dir === null) continue;
    const store = realpathOrResolve(dir);
    const pair = { folder: folderOf(root), dir };
    const known = reaching.get(store);
    if (known === undefined) reaching.set(store, [pair]);
    else known.push(pair);
  }
  const picked = [...reaching].map(([store, pairs]) => holderOf(store, pairs));
  if (picked.length > 1) {
    return { kind: 'many', projects: picked.map(({ dir }) => path.dirname(dir)) };
  }
  if (picked.length === 0) return projectOf(paths);
  return { kind: 'one', storeDir: picked[0].dir, cwd: picked[0].folder };
}

export class StdioRoots {
  private declared = false;
  private paths: RootPaths;
  private pending: PendingRequest | undefined;
  private waitExpired = false;
  private sent = 0;

  constructor(private readonly write: (req: RootsListRequest) => void) {}

  noteRequest(req: McpRequest): void {
    if (req.method === 'initialize') {
      this.declared = declaresRoots(req.params?.capabilities);
    } else if (req.method === 'notifications/roots/list_changed') {
      this.invalidate();
    }
  }

  noteResponse(frame: JsonValue): void {
    const id = isJsonObject(frame) ? frame.id : undefined;
    const request = this.pending;
    if (request === undefined || id !== request.id) {
      log.debug('mcp: dropped a response to no request hippo is waiting on', { id: String(id) });
      return;
    }
    this.pending = undefined;
    if (isJsonObject(frame) && frame.error !== undefined) {
      this.waitExpired = false;
      request.settle(undefined);
      return;
    }
    this.paths = pathsOf(isJsonObject(frame) ? frame.result : undefined);
    request.settle(this.paths);
  }

  async choose(req: McpRequest): Promise<RootsChoice> {
    const modern = requestVersion(req) !== undefined;
    const declared = modern ? declaresRoots(requestCapabilities(req)) : this.declared;
    if (!declared || findHippoStoreDir() !== null) return NO_ROOTS_CHOICE;
    if (!modern) return storeOf((await this.rootPaths()) ?? []);
    // This version lets a server send no request, so the reply asks and the client calls again.
    const answers = req.params?.inputResponses;
    const answer = isJsonObject(answers) ? answers.roots : undefined;
    return answer === undefined ? { kind: 'ask' } : storeOf(pathsOf(answer));
  }

  private rootPaths(): Promise<RootPaths> {
    if (this.paths !== undefined) return Promise.resolve(this.paths);
    if (this.waitExpired) return Promise.resolve(undefined);
    return this.wait(this.pending ?? this.ask());
  }

  private ask(): PendingRequest {
    this.sent += 1;
    const id = `hippo-roots-${this.sent}`;
    let settle!: PendingRequest['settle'];
    const answer = new Promise<RootPaths>((resolve) => {
      settle = resolve;
    });
    const request = { id, answer, settle };
    this.pending = request;
    this.write({ jsonrpc: '2.0', id, method: 'roots/list' });
    return request;
  }

  private async wait(request: PendingRequest): Promise<RootPaths> {
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        if (this.pending === request) this.waitExpired = true;
        resolve(undefined);
      }, ROOTS_WAIT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([request.answer, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  private invalidate(): void {
    this.paths = undefined;
    this.waitExpired = false;
    const stale = this.pending;
    this.pending = undefined;
    stale?.settle(undefined);
  }
}
