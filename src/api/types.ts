// Request context (caller identity and tenant) shared by every API module, plus the recall contract
// error.

import { BadRequestError, ForbiddenError } from '../base/errors/api-errors.js';
import type {
  FolderFiles,
  GlobalGroup,
  Ledger,
  RequiredStore,
  StoreReach,
} from '../base/ports/store.js';
import type { HippoConfig } from '../base/config/config.js';
import type {
  GlobalTargetGroup,
  OptionalGroup,
  SleepGroup,
  StoreWith,
} from '../base/ports/store.js';
import type { ConfiguredFolder } from '../base/config/configured-folder.js';
import type { CallerState } from './callers.js';
import type { Role } from '../base/scope/role.js';
import type { InfraPorts } from '../base/ports/infra.js';
import type { FailureNotices } from '../base/util/failure-notices.js';
import { strengthModelFor } from '../base/memory/eval-switches.js';
import type { StrengthModel } from '../base/memory/strength.js';
import type { EmbedderFor } from '../base/ports/embedder.js';
import type { DetachedWork } from '../domain/search/detached-work.js';

/** Actor identity + role for a Context: the audit-log subject (pass `ctx.actor.subject` to audit helpers) and the role
 *  for admin gating; a viewer reads only.
 *  Role checks happen at the request boundary (e.g. /v1/sleep), except in authCreate, authCreateSelf and
 *  authRevoke (ForbiddenError).
 */
export interface Actor {
  /** 'cli' | 'api_key:<key_id>' | 'mcp' | 'connector:slack' | 'connector:github' */
  subject: string;
  role: Role;
  /** Restricted scopes a member key may read (auth.ts grantScope). Unused for admin actors. */
  scopes?: readonly string[];
  /** Restricted scopes whose held rows a member may decide. Unused for admin actors. */
  reviewScopes?: readonly string[];
  /** An auth resolver vouched for this caller, so its admin role stops at its own tenant. */
  viaAuthResolver?: true;
  /** The host's operator (CLI, stdio MCP, host-tenant admin key): may act beyond its
   * tenant. */
  hostAdmin?: true;
  /** The operator's own CLI, signed with server.key. Server auth sets it; an embedder that builds its own Context can
   * too, and gains nothing it could not pick (it picks the role too). */
  localKey?: true;
  owner?: string; // the person behind the key; task state keys on it
}

/** The operator's global store in reach, with the config.json that ranks its rows and governs
 * its ledger. */
export interface GlobalInReach {
  readonly root: string;
  readonly store: StoreWith<GlobalGroup>;
  readonly config: HippoConfig;
}

/** A store a ledger can sit in, with the config that turns its delivery rows and pilot arm on. */
export interface LedgerHome {
  readonly ledger: Ledger;
  /** Where the store sits, which its delivery rows name by hash. */
  readonly folderFiles: FolderFiles;
  readonly config: HippoConfig;
}

/** A store reach as a composition root sets it: each global store carries its own config, so the
 * api reads no file. */
export interface ContextReach extends Omit<StoreReach, 'global' | 'globalTarget'> {
  readonly global?: GlobalInReach;
  readonly globalTarget?: GlobalTargetInReach;
  /** The Context's own store as a ledger home, set by a root whose store keeps a ledger. */
  readonly ledger?: LedgerHome;
}

/** The global write target a host builds: without `embedderFor` the context's own embedder
 * embeds the copy. */
export type GlobalTargetInReach = Omit<
  ConfiguredFolder<StoreWith<GlobalTargetGroup>>,
  'embedderFor'
> &
  Partial<Pick<ConfiguredFolder<StoreWith<GlobalTargetGroup>>, 'embedderFor'>>;

export interface ProjectWriteCall {
  readonly tenantId: string;
  readonly actor: Readonly<Actor>;
  /** The caller's project name, checked by assertCallerProject. For a write to an existing memory,
   * that memory's stored origin, unchecked. null when the write names no single project. */
  readonly project: string | null;
  /** The project's other names, and each name in its other accent spelling, which names the same
   * project. For a write to a saved memory, only the other spelling of its origin. */
  readonly aliases: readonly string[];
  /** Aborts when the gate passes its deadline. */
  readonly signal: AbortSignal;
}
/** null lets the write run; a string refuses it with 403 and that text; `{ scope }` lets it run,
 * and an open note lands in that restricted scope. */
export type ProjectWriteAnswer = string | null | { readonly scope: string };
export type ProjectWriteGate = (
  call: ProjectWriteCall,
) => ProjectWriteAnswer | Promise<ProjectWriteAnswer>;

export interface Context {
  tenantId: string;
  actor: Actor;
  /** Built by a composition root; every api function reads and writes storage only through it,
   * and reaches an optional group only through `ContextWith`, which a surface proved at boot. */
  readonly store: RequiredStore;
  /** Set by a composition root. Absent, the api reads one project and no global store, as for an
   * integrator's store. */
  reach?: ContextReach;
  /** The store's config, loaded by the composition root once per command or request. */
  readonly config: HippoConfig;
  /** The root's per-caller state: recall rings, each client's last shown ids, and how a write
   * starts a sleep. Absent, a recall keeps no session history and a write starts no sleep. */
  readonly callers?: CallerState;
  /** The key `callers` keeps this client's last shown ids under, set by the surface that knows
   * the client. Absent, a recall or context call keeps none. */
  readonly clientKey?: string;
  /** The client window this request came from, 16 hex; absent, a read counts for each window. */
  readonly window?: string | undefined;
  /** Set while the caller only looks around a clean-up: a memory shown then counts no use. */
  readonly countsNoUse?: boolean;
  /** The client session this request came from, for a command that knows its session and not its
   * window. */
  readonly clientSession?: string | undefined;
  /** The machine, model, embedder and rerankers this context reaches past the store, set by its
   * composition root. */
  readonly infra: InfraPorts;
  /** Aborts when the request passes its deadline, so a call stops starting work nobody waits
   * for. Set by a server or stdio root; the deadline itself rides in the store, whose worker
   * calls wait on it. */
  readonly signal?: AbortSignal | undefined;
  /** Where the root keeps work a call starts and does not wait on, such as an embed, and settles it
   * before closing its stores. Unset, the call waits for that work itself before it returns. */
  readonly detached?: DetachedWork | undefined;
  /** Set by a server root from serve's projectWriteGate; unset, every project is accepted. */
  readonly projectWriteGate?: ProjectWriteGate | undefined;
  /** Deadline for one gate call; unset or not a positive number, 5000 ms. */
  readonly projectWriteGateTimeoutMs?: number | undefined;
}

/** The strength model `ctx` scores by: its root's eval switches with its config's loss-aversion
 * ratio. */
export function strengthOf(ctx: Pick<Context, 'infra' | 'config'>): StrengthModel {
  return strengthModelFor(ctx.infra.evalSwitches, ctx.config.runtime);
}

/** A Context as a published entry takes it: without `infra`, the entry fills in the real ports. */
export type EntryContext<C extends Context = Context> = Omit<C, 'infra'> & {
  readonly infra?: EntryInfraPorts;
};

/** The ports a published entry's caller may hand in; without `failureNotices` the entry warns
 * through its own. */
export type EntryInfraPorts = Omit<InfraPorts, 'failureNotices'> & {
  readonly failureNotices?: FailureNotices;
};

/** A root's reach with the global store's config beside it, loaded when first read: a request that
 * needs none must not fail on a bad file there. `configAt` is the root's own loader, and a promote
 * embeds its copy with `embedderFor`. */
export function contextReach(
  reach: StoreReach,
  configAt: (root: string) => HippoConfig,
  embedderFor: EmbedderFor,
  ledger?: LedgerHome,
): ContextReach {
  const { global, globalTarget, ...rest } = reach;
  // Both name the operator's global store, so one load serves both.
  let last: { readonly root: string; readonly config: HippoConfig } | undefined;
  const at = (root: string): HippoConfig => {
    if (last?.root !== root) last = { root, config: configAt(root) };
    return last.config;
  };
  let withConfig: ContextReach = ledger === undefined ? rest : { ...rest, ledger };
  if (global !== undefined) {
    withConfig = {
      ...withConfig,
      global: {
        ...global,
        get config() {
          return at(global.root);
        },
      },
    };
  }
  if (globalTarget !== undefined) {
    withConfig = {
      ...withConfig,
      globalTarget: {
        store: globalTarget.store,
        embedderFor,
        get config() {
          return at(globalTarget.root);
        },
      },
    };
  }
  return withConfig;
}

/** Whether the root runs under HIPPO_READ_ONLY=1, where a read skips the writes it would make. */
export function readOnlyOf(ctx: Pick<Context, 'config'>): boolean {
  return ctx.config.runtime?.readOnly === true;
}

/** Whether the store serves many people: the root's reach says, else the store's config for an
 * integrator's store. */
export function sharedStoreOf(ctx: Pick<Context, 'reach' | 'config'>): boolean {
  return ctx.reach ? ctx.reach.shared : ctx.config.sharedStore;
}

/** A context whose store sets the optional groups `G`: the surface proved them once, so the api
 * checks nothing. `F` are groups the feature reads where it states its fallback. */
export type ContextWith<
  G extends OptionalGroup = never,
  F extends OptionalGroup = never,
> = Context & {
  readonly store: StoreWith<G, F>;
};

/** A context whose store sets the groups a sleep runs on. */
export type SleepContext = ContextWith<SleepGroup>;

/** The SleepContext the published sleep entry takes. */
export type EntrySleepContext = EntryContext<SleepContext>;

/** Builds process-local Actor values (admin and host admin) for CLI and CLI-run connector
 * Contexts; Bearer-authed callers build Actor from the api_keys row instead. */
export function adminActor(subject: string): Actor {
  return { subject, role: 'admin', hostAdmin: true };
}

/** Throws unless the caller is the host's operator: `action` reaches past the caller's tenant. */
export function requireHostAdmin(ctx: Context, action: string): void {
  if (!ctx.actor.hostAdmin) throw new ForbiddenError(`${action} requires a host admin`);
}

/** The per-person key: an unowned key gets its own bucket by key id rather than sharing one. */
export function ownerOrSubject(actor: Actor): string {
  return actor.owner ?? actor.subject;
}

/** Thrown by `api.recall` on a contract violation; the stable `code` lets callers discriminate
 * without parsing the message. 'fresh_tail_requires_session_id' (needs
 * HIPPO_REQUIRE_SESSION_SCOPED_FRESH_TAIL=1) or 'invalid_scorer_window' (0 would hit an uncapped
 * fallback). */
export class RecallContractError extends BadRequestError {
  public readonly code: 'fresh_tail_requires_session_id' | 'invalid_scorer_window';
  constructor(code: 'fresh_tail_requires_session_id' | 'invalid_scorer_window', message: string) {
    super(message);
    this.name = 'RecallContractError';
    this.code = code;
  }
}
