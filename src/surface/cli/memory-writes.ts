// The memory writes four CLI verbs make (remember, forget, archive, promote), behind one interface
// with two implementations: the store itself, or the `hippo serve` that answers for the folder.
// Each command picks one, once.

import type { ConfidenceLevel, MemoryEntry, MemoryKind } from '../../base/memory/entry.js';
import { Layer } from '../../base/memory/entry.js';
import { NotFoundError } from '../../base/errors/api-errors.js';
import { RawAppendOnlyError } from '../../base/errors/raw-append-only.js';
import { envApiKey, envRequireServer } from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import {
  compareSemver,
  FULL_REMOVAL_MIN_VERSION,
  PACKAGE_VERSION,
} from '../../base/util/version.js';
import * as api from '../../api/index.js';
import type { ContextWith } from '../../api/types.js';
import { isSharedStore } from '../../host/config-file.js';
import {
  isFolderId,
  isNamedByFolder,
  sharedId,
  type ProjectIdentity,
} from '../../base/scope/project-identity.js';
import { type ServerInfo, detectServer, removePidfileIfOwned } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import * as client from './client.js';
import { type CliContext, cliApiContext, cliInfra } from './api-context.js';
import { fail } from './exit.js';
import { printError } from './output.js';
import { notFoundText, requireInit, workingFolder } from './shared.js';
import { cliGlobalRoot } from './cli-global.js';

/** One `hippo remember`, every flag parsed and checked. */
export interface RememberRequest {
  readonly content: string;
  /** Every tag the row stores, the path and scope tags of this process included. */
  readonly tags: readonly string[];
  /** The tags the caller typed, which schema fit is scored on. */
  readonly fitTags: readonly string[];
  readonly kind: MemoryKind | undefined;
  readonly scope: string | undefined;
  readonly owner: string | undefined;
  readonly artifactRef: string | undefined;
  /** The conversation text that led into the memory. */
  readonly leadIn: string | undefined;
  // Only a write on the store honours the fields below, as the server sets its own; the verb writes
  // locally for them.
  readonly pinned: boolean;
  readonly confidence: ConfidenceLevel;
  readonly force: boolean;
  readonly extract: boolean;
  readonly source: string;
  /** The project's name for a row of the home store. */
  readonly project?: string;
  /** The chat whose later request for privacy takes the note back. */
  readonly sessionId?: string | undefined;
}

/** `stored`: written here, with the row as the store holds it. `relayed`: the server at `via`
 * wrote it. */
export type Remembered =
  | { readonly status: 'skipped'; readonly reason: string; readonly score: number }
  | {
      readonly status: 'stored';
      readonly entry: MemoryEntry;
      readonly startedWeak?: api.StartedWeak;
      readonly warnings: readonly string[];
      /** Runs fact extraction on the row; the verb calls it once it has reported the write. */
      readonly extraction: () => Promise<api.FactExtraction>;
    }
  | {
      readonly status: 'relayed';
      readonly id: string;
      readonly kind: MemoryKind;
      readonly tenantId: string;
      readonly via: string;
      readonly startedWeak?: api.StartedWeak;
      readonly warnings: readonly string[];
      /** Set when the server held the write for review. */
      readonly quarantined?: { readonly reason: string };
    };

export interface Promoted {
  readonly globalId: string;
  /** On a shared store: the row's origin project, null when it has none. */
  readonly originProject?: string | null;
  /** Set when the copy waits for an admin. */
  readonly held?: true;
  /** The global store's folder, when this process wrote the copy. */
  readonly globalStore?: string;
}

/** The same writes on the store and on the server. A refusal prints its reason and throws
 * CliExit(1). */
export interface MemoryWrites {
  remember(request: RememberRequest): Promise<Remembered>;
  forget(id: string): Promise<api.RemovalReport>;
  archive(id: string, reason: string): Promise<api.RemovalReport>;
  promote(id: string, to?: string): Promise<Promoted>;
}

const SERVED_KEY_HINT =
  'hippo serve is running, so the CLI acts as the key in HIPPO_API_KEY, or as the member key in server.key without ' +
  'one: set HIPPO_API_KEY to that key or an admin key.';

const FOREIGN_KEY_HINT =
  'hippo serve runs for this folder and does not know the key in HIPPO_API_KEY: unset it here to write with the ' +
  "server's own server.key.";

/** What `hippo forget <id>` says when the store refuses it; the dry run says the same. */
export async function forgetRefusal(
  ctx: ContextWith<'dormant'>,
  id: string,
  cause: unknown,
): Promise<string> {
  if (cause instanceof RawAppendOnlyError) {
    return (
      `Cannot forget ${id}: it is a raw, append-only memory. ` +
      `Delete it for good, keeping its metadata and your reason: ` +
      `hippo forget ${id} --archive --reason "<why>"`
    );
  }
  // Cleanup can fail after the delete commits. Keep the actual error.
  if (!(cause instanceof NotFoundError)) return `Cannot forget ${id}: ${errorMessage(cause)}`;
  // Sleep moved it to the dormant store, so point at the command that owns it.
  if (await api.isDormant(ctx, id)) {
    return (
      `${id} is dormant, not in active memory. Delete it for good: hippo dormant forget ${id} ` +
      `(or bring it back: hippo dormant restore ${id})`
    );
  }
  return notFoundText(ctx.tenantId, id);
}

/** What `hippo forget <id> --archive` says when it is refused; the dry run says the same. */
export function archiveRefusal(id: string, reason: string): string {
  return `Could not archive ${id}: ${reason}`;
}

function promoteRefusal(reason: string): string {
  return `Failed to promote: ${reason}`;
}

/** The writes on the store at `root`, which must exist by the time one runs. */
export function localWrites(root: string, tenantId: string): MemoryWrites {
  const context = (): CliContext => {
    requireInit(root);
    return cliApiContext(root, tenantId);
  };
  return {
    remember: (request) => rememberHere(context(), request),
    async forget(id) {
      const ctx = context();
      try {
        return await api.forget(ctx, id);
      } catch (err) {
        fail(await forgetRefusal(ctx, id, err));
      }
    },
    async archive(id, reason) {
      const ctx = context();
      try {
        return await api.rawArchive(ctx, id, reason);
      } catch (err) {
        fail(archiveRefusal(id, errorMessage(err)));
      }
    },
    async promote(id, to) {
      const ctx = context();
      try {
        const { globalId, originProject, held } = await api.promote(ctx, id, { to });
        if (held) return { globalId, held };
        // An in-place promote on a shared store wrote no copy into the global store.
        return originProject !== undefined
          ? { globalId, originProject }
          : { globalId, globalStore: cliGlobalRoot() };
      } catch (err) {
        fail(promoteRefusal(errorMessage(err)));
      }
    },
  };
}

async function rememberHere(ctx: CliContext, request: RememberRequest): Promise<Remembered> {
  const outcome = await api.rememberLocally(ctx, {
    content: request.content,
    kind: request.kind,
    scope: request.scope,
    owner: request.owner,
    artifactRef: request.artifactRef,
    leadIn: request.leadIn,
    tags: request.tags,
    fitTags: request.fitTags,
    layer: Layer.Episodic,
    pinned: request.pinned,
    source: request.source,
    confidence: request.confidence,
    force: request.force,
    project: request.project,
    sessionId: request.sessionId,
  });
  if (outcome.status === 'skipped') return outcome;
  const { entry, startedWeak, warnings } = outcome;
  const extraction = () => api.extractRememberedFacts(ctx, entry, { requested: request.extract });
  return { status: 'stored', entry, warnings, extraction, startedWeak };
}

/** Falling back to the store would mask a misconfiguration and drop HIPPO_API_KEY, so
 * HIPPO_REQUIRE_SERVER throws. */
function failIfServerRequired(reason: string, fix = 'Start `hippo serve`'): void {
  if (envRequireServer()) {
    throw new Error(
      `hippo: HIPPO_REQUIRE_SERVER is set but ${reason}. ` +
        `${fix}, or unset HIPPO_REQUIRE_SERVER to allow direct-mode fallback.`,
    );
  }
}

/** A server started before an upgrade still runs the old code, and drops an option it does not know. */
function tellOtherVersion({ version, pid }: ServerInfo): void {
  if (version === undefined || version === PACKAGE_VERSION) return;
  printError(
    `hippo serve (pid ${pid}) runs hippo ${version} and this command is ${PACKAGE_VERSION}: ` +
      'stop it and start it again to use the new version.',
  );
}

const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;

/** Whether the server's own removal can leave words of a note; so can one with no version to read. */
function leavesWords({ version }: ServerInfo): boolean {
  if (version === undefined || !PLAIN_VERSION.test(version)) return true;
  return compareSemver(version, FULL_REMOVAL_MIN_VERSION) < 0;
}

function tellWordsStay({ version, pid }: ServerInfo): void {
  const runs =
    version !== undefined && PLAIN_VERSION.test(version)
      ? `runs hippo ${version}`
      : 'runs an older hippo';
  printError(
    `hippo serve (pid ${pid}) ${runs}, which can leave words of a forgotten note in the store: ` +
      'stop it and start it again before you forget more notes.',
  );
}

/** The writes for this command: to the `hippo serve` that answers for `hippoRoot`, else on its
 * store. A removal also stays on the store when the server is too old to clear every word. */
export async function pickWrites(
  hippoRoot: string,
  tenantId: string,
  { removesNote = false }: { readonly removesNote?: boolean } = {},
): Promise<MemoryWrites> {
  const local = localWrites(hippoRoot, tenantId);
  const server = await detectServer(hippoRoot);
  if (server) {
    // The local key writes under the server's tenant; a HIPPO_API_KEY names its own.
    if (server.tenant !== undefined && server.tenant !== tenantId && envApiKey() === undefined) {
      failIfServerRequired(
        `the server on this store (pid ${server.pid}) works for tenant "${server.tenant}" ` +
          `and this terminal is on tenant "${tenantId}"`,
        "Set HIPPO_TENANT to the server's tenant",
      );
      return local;
    }
    if (removesNote && leavesWords(server)) {
      // Only the server can answer for a required server or for the tenant of a given key.
      if (!envRequireServer() && envApiKey() === undefined) {
        tellOtherVersion(server);
        return local;
      }
      tellWordsStay(server);
    } else tellOtherVersion(server);
    return serverWrites(hippoRoot, server, local);
  }
  failIfServerRequired('no running server was detected for this hippoRoot');
  return local;
}

/** Turns an answer the server refused into the verb's own message. */
type Refused = (err: Error) => never;

/** The server's reason, with the key hint when it refused this caller's key or rights. */
function servedReason(err: Error): string {
  if (err instanceof client.HttpResponseError && err.status === 401 && envApiKey() !== undefined) {
    return `${err.message}. ${FOREIGN_KEY_HINT}`;
  }
  const refused = err instanceof client.HttpResponseError && err.status === 403;
  return refused ? `${errorMessage(err)}. ${SERVED_KEY_HINT}` : errorMessage(err);
}

function serverWrites(hippoRoot: string, server: ServerInfo, local: MemoryWrites): MemoryWrites {
  const apiKey = callerKey(hippoRoot);
  const send = <T>(
    request: () => Promise<T>,
    refused: Refused,
    fallBack: () => Promise<T>,
  ): Promise<T> => sendOrFallBack(hippoRoot, server, { request, refused, fallBack });
  return {
    remember: (request) =>
      send(
        async () =>
          relayed(server, await client.postRemember(server.url, apiKey, relayedRequest(request))),
        (err) => {
          throw new Error(servedReason(err), { cause: err });
        },
        () => local.remember(request),
      ),
    forget: (id) =>
      send<api.RemovalReport>(
        () => client.postForget(server.url, apiKey, id),
        (err) => {
          // A refusal names the id; a fault of the server names nothing.
          const fault = err instanceof client.HttpResponseError && err.status >= 500;
          return fail(`${fault ? `Cannot forget ${id}: ` : ''}${servedReason(err)}`);
        },
        () => local.forget(id),
      ),
    archive: (id, reason) =>
      send<api.RemovalReport>(
        () => client.postArchiveRaw(server.url, apiKey, { id, reason }),
        (err) => fail(archiveRefusal(id, servedReason(err))),
        () => local.archive(id, reason),
      ),
    promote: (id, to) =>
      send(
        async (): Promise<Promoted> => {
          // The server learns a shared folder's project from the caller, as remember sends none.
          const infra = cliInfra();
          const project = isSharedStore(hippoRoot)
            ? callerProjectOf(infra.machine.projectIdentity(workingFolder({ infra })))
            : undefined;
          return client.postPromote(server.url, apiKey, id, project, to);
        },
        (err) => fail(promoteRefusal(servedReason(err))),
        () => local.promote(id, to),
      ),
  };
}

/** The wire shape of a folder's project: legacyName is a folder name, which would pool every
 * same-named folder, so it never goes. A blank name sends none, and the server says why. */
export function callerProjectOf(
  identity: ProjectIdentity,
): { name: string; aliases: string[] } | undefined {
  if (identity.name === '') return undefined;
  if (isNamedByFolder(identity)) return { name: sharedId(identity), aliases: [] };
  const others = (identity.aliases ?? []).filter((a) => a !== identity.legacyName);
  // Beside a folder id stand the folder's earlier bare names, which other projects may have too.
  const once = others.some(isFolderId);
  const aliases = once ? others.filter((a) => isFolderId(a) || a.includes('/')) : others;
  return { name: identity.name, aliases };
}

function relayedRequest(request: RememberRequest): api.RememberOptions {
  const { content, kind, scope, owner, artifactRef, leadIn } = request;
  return { content, kind, scope, owner, artifactRef, leadIn, tags: [...request.tags] };
}

function relayed(server: ServerInfo, reply: api.RememberResult | api.RememberSkipped): Remembered {
  if ('skipped' in reply) return { status: 'skipped', ...reply.skipped };
  const { id, kind, tenantId, startedWeak, warnings = [], quarantined } = reply;
  return {
    status: 'relayed',
    id,
    kind,
    tenantId,
    via: server.url,
    warnings,
    startedWeak,
    quarantined,
  };
}

interface ServedCall<T> {
  readonly request: () => Promise<T>;
  readonly refused: Refused;
  /** The same write on the store, for a request the server never got. */
  readonly fallBack: () => Promise<T>;
}

/** Sends one write. A request that never left runs on the store and heals the stale pidfile; one
 * that may have landed is never replayed, as every write here is non-idempotent. */
async function sendOrFallBack<T>(
  hippoRoot: string,
  server: ServerInfo,
  call: ServedCall<T>,
): Promise<T> {
  try {
    return await call.request();
  } catch (err) {
    // The client throws only Error, so anything else is a bug for runCli to report as it is.
    if (!(err instanceof Error)) throw err;
    const failure = client.classifyTransportFailure(err);
    if (failure === 'none') return call.refused(err);
    if (failure === 'delivery-unknown') {
      log.debug(
        'a served write may have landed, so it is not replayed on the store',
        errorFields(err),
      );
      const reason = client.deliveryUnknownReason(err, server.url);
      fail(`hippo: ${reason} Check with \`hippo recall\` before running this again.`);
    }
    failIfServerRequired('the server pidfile was stale (connection refused)');
    log.warn('stale server pidfile detected, falling back to direct mode', errorFields(err));
    // Removed only if it still names the dead server: a newer server may have rewritten it since
    // the probe.
    removePidfileIfOwned(hippoRoot, { pid: server.pid, startedAt: server.started_at });
    return call.fallBack();
  }
}
