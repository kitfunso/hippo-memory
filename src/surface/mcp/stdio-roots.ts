import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorFields, log } from '../../base/util/log.js';
import { type JsonValue, isJsonNumber, isJsonObject, isJsonString } from '../../base/util/json.js';
import { findHippoStoreDir } from '../../host/project-identity.js';
import { realpathOrResolve } from '../../host/real-path.js';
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

  constructor(private readonly write: (req: RootsListRequest) => void) {}

  noteRequest(req: McpRequest): void {
    if (req.method === 'initialize') {
      const capabilities = req.params?.capabilities;
      this.declared = isJsonObject(capabilities) && isJsonObject(capabilities.roots);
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
    const rootsOf = new Map<string, string[]>();
    for (const root of (await this.rootPaths()) ?? []) {
      const dir = findHippoStoreDir(root);
      if (dir === null) continue;
      const storeDir = realpathOrResolve(dir);
      const reaching = rootsOf.get(storeDir);
      if (reaching === undefined) rootsOf.set(storeDir, [root]);
      else reaching.push(root);
    }
    const stores = [...rootsOf];
    if (stores.length > 1) {
      return { kind: 'many', projects: stores.map(([storeDir]) => path.dirname(storeDir)) };
    }
    if (stores.length === 0) return NO_ROOTS_CHOICE;
    const [storeDir, reaching] = stores[0];
    const holder = path.dirname(storeDir);
    const cwd = reaching.find((root) => realpathOrResolve(root) === holder) ?? reaching[0];
    return { kind: 'one', storeDir, cwd };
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
