import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorFields, log } from '../../base/util/log.js';
import { type JsonValue, isJsonNumber, isJsonObject, isJsonString } from '../../base/util/json.js';
import { findHippoStoreDir } from '../../host/project-identity.js';
import { isFile, realpathOrResolve } from '../../host/real-path.js';
import type { McpRequest } from './json-rpc.js';

const ROOTS_WAIT_MS = 2000;

export interface RootsListRequest {
  jsonrpc: '2.0';
  id: string;
  method: 'roots/list';
}

type RootPaths = readonly string[] | undefined;

type RootsChoice =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly storeDir: string; readonly cwd: string }
  | { readonly kind: 'many'; readonly projects: readonly string[] };

export const NO_ROOTS_CHOICE: RootsChoice = { kind: 'none' };

export function severalProjectsText(projects: readonly string[]): string {
  const named = `${projects.length} projects with a hippo store: ${projects.join(', ')}`;
  const advice = 'hippo cannot tell which store this call is for. Open one project per window.';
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

function pathsOf(frame: JsonValue): readonly string[] {
  const result = isJsonObject(frame) ? frame.result : undefined;
  const roots = isJsonObject(result) ? result.roots : undefined;
  if (!Array.isArray(roots)) return [];
  return roots.flatMap((root) => {
    const uri = isJsonObject(root) ? root.uri : undefined;
    const local = isJsonString(uri) ? localPath(uri) : undefined;
    return local === undefined ? [] : [local];
  });
}

export class StdioRoots {
  private declared = false;
  private paths: RootPaths;
  private pending: PendingRequest | undefined;
  private waitExpired = false;
  private sent = 0;

  /** The client's name from `initialize`, which a card comment uses as its author. */
  clientName: string | undefined;

  constructor(private readonly write: (req: RootsListRequest) => void) {}

  noteRequest(req: McpRequest): void {
    if (req.method === 'initialize') {
      const capabilities = req.params?.capabilities;
      this.declared = isJsonObject(capabilities) && isJsonObject(capabilities.roots);
      const info = req.params?.clientInfo;
      this.clientName = isJsonObject(info) && isJsonString(info.name) ? info.name : undefined;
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
    this.paths = pathsOf(frame);
    request.settle(this.paths);
  }

  async choose(): Promise<RootsChoice> {
    if (!this.declared || findHippoStoreDir() !== null) return NO_ROOTS_CHOICE;
    const reaching = new Map<string, RootStore[]>();
    for (const root of (await this.rootPaths()) ?? []) {
      const dir = findHippoStoreDir(root);
      if (dir === null) continue;
      const store = realpathOrResolve(dir);
      const pair = { folder: isFile(root) ? path.dirname(root) : root, dir };
      const known = reaching.get(store);
      if (known === undefined) reaching.set(store, [pair]);
      else known.push(pair);
    }
    const picked = [...reaching].map(([store, pairs]) => holderOf(store, pairs));
    if (picked.length > 1) {
      return { kind: 'many', projects: picked.map(({ dir }) => path.dirname(dir)) };
    }
    if (picked.length === 0) return NO_ROOTS_CHOICE;
    return { kind: 'one', storeDir: picked[0].dir, cwd: picked[0].folder };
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
