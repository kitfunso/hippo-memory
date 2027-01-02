import type { IncomingMessage, ServerResponse } from 'node:http';
import { contextReach, type Context } from '../../../api/index.js';
import { claudeHookTurn, PROMPT_RECALL_MS } from '../../../api/claude-hook.js';
import type { HippoConfig } from '../../../base/config/config.js';
import { HttpError, requestExpiry } from '../../../base/errors/http-errors.js';
import type { HippoStore, StoreReach } from '../../../base/ports/store.js';
import type { StoreGroups } from '../../../base/ports/store-index.js';
import type { Ledger } from '../../../base/ports/store/ledger.js';
import {
  activeScopeOf,
  envBodyTimeoutMs,
  envPromptRecallMs,
  flagSpelling,
  noModelLine,
} from '../../../base/util/env.js';
import { isJsonString } from '../../../base/util/json.js';
import { log } from '../../../base/util/log.js';
import {
  narrowedLimits,
  RequestDeadline,
  type RequestLimits,
} from '../../../base/util/request-scope.js';
import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import { bodyDeadlineMs, isHeaderString, readBody, sendJson } from '../../http/http-util.js';
import { defaultReach } from '../../open-store.js';
import { buildContextWithAuth, isLocalCaller } from '../auth.js';
import { budgetedLedger } from '../budgeted-ledger.js';
import { isAbandoned } from '../deadline.js';
import { hookTarget, type HookTarget } from '../prompt-hook-target.js';
import type { AuthedRouteRequest, ResolvedServeOptions } from '../types.js';
import { parseJsonObjectText } from '../validation.js';

const KEY_LOOKUP_MS = 5000;
const PROMPT_HOOK_BODY_MAX_BYTES = 4 * 1024 * 1024;

const HEADER = {
  readOnly: 'x-hippo-read-only',
  recall: 'x-claude-hippo-recall',
  dedupe: 'x-claude-hippo-dedupe',
  scope: 'x-hippo-scope',
  gstack: 'x-gstack-skill',
  openclaw: 'x-openclaw-skill',
  tenant: 'x-hippo-tenant',
} as const;

interface HookHeaders {
  readonly readOnly: boolean;
  readonly recallOff: boolean;
  readonly dedupeOff: boolean;
  readonly scope: string | null;
  readonly tenant: string;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return isHeaderString(value) ? value : undefined;
}

function hookHeaders(req: IncomingMessage): HookHeaders {
  const readOnly = flagSpelling(header(req, HEADER.readOnly));
  if (readOnly === 'unknown') {
    throw new HttpError(400, `${HEADER.readOnly}: send 1, true, on, 0, false or off`);
  }
  const off = (name: string): boolean => header(req, name)?.toLowerCase() === 'off';
  return {
    readOnly: readOnly === 'on',
    recallOff: off(HEADER.recall),
    dedupeOff: off(HEADER.dedupe),
    scope: activeScopeOf([HEADER.scope, HEADER.gstack, HEADER.openclaw].map((n) => header(req, n))),
    tenant: header(req, HEADER.tenant)?.trim() || DEFAULT_TENANT_ID,
  };
}

const sealedTurns = new WeakSet<IncomingMessage>();

export function wasSealedTurn(req: IncomingMessage): boolean {
  return sealedTurns.has(req);
}

function sealedTurn(req: IncomingMessage): boolean {
  const spelled = flagSpelling(header(req, HEADER.readOnly));
  return spelled === 'on' || spelled === 'unknown';
}

function sealedServer(opts: ResolvedServeOptions): boolean {
  return opts.configAt(opts.promptHook.storeDir).runtime?.readOnly === true;
}

function keyReader(opts: ResolvedServeOptions, sealed: boolean): HippoStore {
  const { builtInAuth, storeDir, storesAt } = opts.promptHook;
  if (!builtInAuth) return opts.store;
  const keyLookup = { deadline: new RequestDeadline(KEY_LOOKUP_MS) };
  const stores = storesAt(storeDir, narrowedLimits(opts.promptHook.limits, keyLookup));
  return sealed ? stores.sealedReader : stores.reader;
}

export function sealPromptTurn(req: IncomingMessage, opts: ResolvedServeOptions): boolean {
  const sealed = sealedTurn(req) || sealedServer(opts);
  if (sealed) sealedTurns.add(req);
  return sealed;
}

export async function promptHookCaller(
  req: IncomingMessage,
  opts: ResolvedServeOptions,
  label: string,
): Promise<Context> {
  const sealed = sealPromptTurn(req, opts);
  if (!isLocalCaller(req)) throw new HttpError(403, `${label} is loopback-only`);
  return buildContextWithAuth(req, { ...opts, store: keyReader(opts, sealed) }, 'prompt-hook');
}

interface HookScope {
  readonly caller: Context;
  readonly opts: ResolvedServeOptions;
  readonly target: HookTarget;
  readonly headers: HookHeaders;
}

function turnConfigs(
  opts: ResolvedServeOptions,
  headers: HookHeaders,
): (root: string) => HippoConfig {
  const configs = new Map<string, HippoConfig>();
  return (root) => {
    const known = configs.get(root);
    if (known !== undefined) return known;
    const config = opts.configAt(root);
    const readOnly = headers.readOnly || config.runtime?.readOnly === true;
    const activeScope = headers.scope ?? undefined;
    const made = { ...config, runtime: { ...config.runtime, readOnly, activeScope } };
    configs.set(root, made);
    return made;
  };
}

function hookContexts({
  caller,
  opts,
  target,
  headers,
}: HookScope): (limits?: RequestLimits) => Context {
  const { promptHook } = opts;
  const configAt = turnConfigs(opts, headers);
  const config = configAt(target.root);
  const readOnly = config.runtime?.readOnly === true;
  const readerAt = (root: string, limits?: RequestLimits): HippoStore & StoreGroups => {
    const stores = promptHook.storesAt(root, limits);
    return readOnly ? stores.sealedReader : stores.reader;
  };
  const ledgerAt = (root: string, limits: RequestLimits): Ledger => {
    const stores = promptHook.storesAt(root, limits);
    return readOnly ? stores.sealedReaderLedger : stores.readerLedger;
  };
  const probed = defaultReach({
    hippoRoot: target.root,
    store: readerAt(target.root),
    openGlobal: (root) => readerAt(root),
    host: promptHook.host,
  });
  return (limits) => {
    const bound = narrowedLimits(promptHook.limits, limits ?? {});
    const reader = readerAt(target.root, bound);
    const books = readOnly ? reader : promptHook.storesAt(target.root, bound).writer;
    const reads = (readLimits: RequestLimits) =>
      ledgerAt(target.root, narrowedLimits(bound, readLimits));
    const ledger = {
      ledger: budgetedLedger(
        { books: books.ledger, reads, request: promptHook.limits },
        opts.detached,
        readOnly,
      ),
      folderFiles: reader.folderFiles,
      config,
    };
    const reach =
      limits === undefined ? probed : reboundReach(probed, (root) => readerAt(root, bound));
    return {
      ...caller,
      projectWriteGate: undefined, // no team rows: a hook key's mark protects no later save
      store: reader,
      config,
      reach: contextReach(reach, configAt, caller.infra.embedderFor, ledger),
    };
  };
}

function reboundReach(
  reach: StoreReach,
  readerAt: (root: string) => HippoStore & StoreGroups,
): StoreReach {
  const { global, globalTarget } = reach;
  return {
    ...reach,
    global: global && { root: global.root, store: readerAt(global.root) },
    globalTarget: globalTarget && { root: globalTarget.root, store: readerAt(globalTarget.root) },
  };
}

async function hookTurnText(
  ctx: Context,
  opts: ResolvedServeOptions,
  stdinText: string,
  headers: HookHeaders,
): Promise<string> {
  const cwd = parseJsonObjectText(stdinText)['cwd'];
  if (!isJsonString(cwd) || cwd.trim() === '') {
    throw new HttpError(400, 'the hook payload names no cwd');
  }
  const { storeDir, globalRoot, realPath } = opts.promptHook;
  const sealed = headers.readOnly || sealedServer(opts);
  const target = hookTarget(cwd, storeDir, globalRoot, sealed, realPath);
  if (target === null) return '';
  const scope: HookScope = { caller: ctx, opts, target, headers };
  const contextFor = hookContexts(scope);
  const hook = contextFor();
  if (hook.config.runtime?.readOnly === true) {
    await opts.promptHook.storesAt(target.root).sealedReader.readiness.ping();
  } else {
    await opts.promptHook.setUp(target.root);
  }
  if (hook.config.smallModel.checkRecall && hook.infra.llm === undefined) {
    const line = noModelLine('smallModel.checkRecall is true', 'note check');
    log.once('small-model-check-recall', 'warn', line);
  }
  return claudeHookTurn(hook, {
    stdinText,
    project: ctx.infra.machine.projectIdentity(cwd, target.root),
    scope: headers.scope,
    recall: {
      on: !headers.recallOff,
      budgetMs: envPromptRecallMs() ?? PROMPT_RECALL_MS,
      pause: opts.promptHook.recall,
      within: contextFor,
    },
    request: opts.promptHook.limits,
    dedupe: !headers.dedupeOff,
    sessionTurns: opts.promptHook.sessionTurns,
  });
}

export async function handleContextPrompt({
  req,
  res,
  opts,
  ctx,
}: AuthedRouteRequest): Promise<void> {
  const headers = hookHeaders(req);
  if (headers.tenant !== ctx.tenantId) {
    throw new HttpError(403, `${HEADER.tenant} names a tenant other than the key's`);
  }
  const stdinText = await readBody(req, {
    maxBytes: PROMPT_HOOK_BODY_MAX_BYTES,
    deadlineMs: bodyDeadlineMs(envBodyTimeoutMs()),
  });
  const text = await hookTurnText(ctx, opts, stdinText, headers);
  sendHookReply(res, opts.promptHook.limits, text);
}

function sendHookReply(res: ServerResponse, limits: RequestLimits, text: string): void {
  if (isAbandoned(res)) return;
  const expired = requestExpiry(limits);
  if (expired !== undefined) throw expired;
  if (!text) {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendJson(res, 200, {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
  });
}
