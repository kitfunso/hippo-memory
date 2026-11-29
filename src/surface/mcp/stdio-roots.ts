import { fileURLToPath } from 'node:url';
import { errorFields, log } from '../../base/util/log.js';
import { type JsonValue, isJsonNumber, isJsonObject, isJsonString } from '../../base/util/json.js';
import { findHippoStoreDir } from '../../host/project-identity.js';
import type { McpRequest } from './json-rpc.js';

const ROOTS_WAIT_MS = 2000;

export interface RootsListRequest {
  jsonrpc: '2.0';
  id: string;
  method: 'roots/list';
}

type RootPaths = readonly string[] | undefined;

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
    this.paths = pathsOf(frame);
    request.settle(this.paths);
  }

  async storeDir(): Promise<string | null> {
    if (!this.declared || findHippoStoreDir() !== null) return null;
    for (const root of (await this.rootPaths()) ?? []) {
      const dir = findHippoStoreDir(root);
      if (dir !== null) return dir;
    }
    return null;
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
