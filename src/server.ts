import type { SlackAccessDeps, SlackAccessReader } from './surface/connectors/slack/access.js';
import type { GitHubRepoAccess } from './surface/connectors/github/access.js';
import {
  type Actor,
  authCreate as authCreateIn,
  type AuthCreateOptions,
  type AuthCreateResult,
  authCreateSelf as authCreateSelfIn,
  type AuthCreateSelfOptions,
  type AuthCreateSelfResult,
  authRevoke as authRevokeIn,
  type AuthRevokeResult,
  type EntryContext as Context,
} from './api/index.js';
import {
  authCreateHookKey as authCreateHookKeyIn,
  type AuthCreateHookKeyOptions,
} from './api/auth/hook-key.js';
import { withEntryInfra } from './surface/entry-infra.js';
import type {
  ConnectorEntryContext as ConnectorCommandContext,
  ImportReport,
} from './surface/cli/connector-source.js';
import type { WaitingKind } from './surface/connectors/ingest.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from './base/errors/api-errors.js';

/** Mints a key stamped by the caller's clock, else the host's. */
export function authCreate(ctx: Context, opts: AuthCreateOptions): Promise<AuthCreateResult> {
  return authCreateIn(withEntryInfra(ctx), opts);
}

/** Mints a member key that opens only POST /v1/context/prompt, for an admin caller, stamped by the
 * caller's clock, else the host's. */
export function authCreateHookKey(
  ctx: Context,
  opts: AuthCreateHookKeyOptions,
): Promise<AuthCreateResult> {
  return authCreateHookKeyIn(withEntryInfra(ctx), opts);
}

/** Mints the signed-in caller's own key, stamped by the caller's clock, else the host's. */
export function authCreateSelf(
  ctx: Context,
  opts: AuthCreateSelfOptions,
): Promise<AuthCreateSelfResult> {
  return authCreateSelfIn(withEntryInfra(ctx), opts);
}

/** Revokes a key, stamped by the caller's clock, else the host's. */
export function authRevoke(ctx: Context, keyId: string): Promise<AuthRevokeResult> {
  return authRevokeIn(withEntryInfra(ctx), keyId);
}

/** Runs one `slack` or `github` CLI verb on ctx's store, with the CLI's flags and help, and
 * resolves to the exit code the CLI sets. `argv` omits the program name, as
 * `['github', 'dlq', 'replay', '12', '--force']`. Only the argv shape and the exit codes 0, 1, 2
 * and 3 are a semver promise: output goes to the process console and its text may change between
 * releases. A store without the connector groups rejects with StoreNotPortedError. ctx takes no
 * actor: each verb acts as its own CLI admin actor, so audit rows read the same on every store.
 * These are operator calls: `ctx.tenantId` does not bound them, because a replay lands in the
 * tenant today's routes name and `workspaces add`, `list` and `remove` read and change the
 * store-wide team map, so a host must gate them as admin. A write starts auto-sleep only when
 * `ctx.callers` carries an auto-sleep host. The runner never opens hippo.db, so it writes to ctx's
 * store whatever HIPPO_READ_ONLY says; a host that wants no writes hands in a read-only store or
 * does not call the write verbs. The verbs read their secrets and switches from the host's
 * process.env (GITHUB_WEBHOOK_SECRET, GITHUB_WEBHOOK_SECRET_PREVIOUS, GITHUB_TOKEN,
 * SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, SLACK_TEAM_ID, GITHUB_ENTERPRISE_URL,
 * GITHUB_ENTERPRISE_BARE_REFS_HOST, GITHUB_TRUSTED_USER_IDS and the two unknown-route fallback
 * switches), so a host without GITHUB_WEBHOOK_SECRET skips the replay signature re-check. The
 * standalone `--version`, `-v`, `--help`, `-h`, `help` and an empty argv print the version or both
 * verbs' usage and resolve to 0, as in the CLI. Any other command prints a message and resolves to
 * 1. */
export async function runConnectorCommand(
  ctx: ConnectorCommandContext,
  argv: readonly string[],
): Promise<number> {
  return (await import('./cli.js')).runConnectorCommandIn(withEntryInfra(ctx), argv);
}

export type { ConnectorCommandContext, ImportReport, WaitingKind };

export { serve } from './surface/server/boot.js';
// A worker process embeds the store's memories: folderIndex builds the target embedAll takes.
export { embedAll } from './domain/search/embed-memories.js';
export { folderIndex } from './surface/folder-index.js';
export { promptHookContext } from './surface/server/prompt-hook-context.js';

// Add-on packages mint and revoke keys through these without importing the whole api surface.
export {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type AuthCreateHookKeyOptions,
  type AuthCreateSelfOptions,
  type AuthCreateSelfResult,
  type AuthRevokeResult,
  type Context,
  type Actor,
};
export { isCrossSite, LOOPBACK_HOST_HEADER } from './surface/http/http-util.js';
export { clientIpForRateLimit } from './surface/server/client-ip.js';
export { isLoopback, isReservedActor } from './surface/server/auth.js';
/** Reads the private channels, their members and the accounts that `token` can see. Each call gives
 * the whole list or rejects, and waits between pages. The token needs `users:read.email` for emails. */
export function slackAccessReader(token: string, deps?: SlackAccessDeps): SlackAccessReader {
  const load = async (): Promise<SlackAccessReader> =>
    (await import('./surface/connectors/slack/access.js')).slackAccessReader(token, deps);
  return {
    privateChannels: async () => (await load()).privateChannels(),
    channelMembers: async (channelId) => (await load()).channelMembers(channelId),
    accounts: async () => (await load()).accounts(),
  };
}

/** Reads who can see one repository, with the site and the credential that `hippo github backfill`
 * takes from the environment. A bad setting rejects the read. Make a new reader after a change of
 * the credential or of the App installation. */
export function githubRepoAccessFromEnv(
  repoFullName: string,
  signal?: AbortSignal,
): () => Promise<GitHubRepoAccess> {
  let read: (() => Promise<GitHubRepoAccess>) | undefined;
  return async () => {
    read ??= (await import('./surface/cli/github-access.js')).githubRepoAccessFromEnv(
      repoFullName,
      signal,
    );
    return read();
  };
}

export { resolveTenant as connectorTenant } from './surface/connectors/tenant-route.js';
export type {
  SlackAccessDeps,
  SlackAccessReader,
  SlackAccount,
  SlackAccounts,
  SlackPrivateChannel,
} from './surface/connectors/slack/access.js';
export type { GitHubCollaborator, GitHubRepoAccess } from './surface/connectors/github/access.js';
export type {
  OnSourceAccessChange,
  SourceAccessChange,
} from './surface/connectors/source-access.js';
export type {
  AddonCall,
  AddonRoute,
  AuthResolver,
  KeyGrants,
  KeyGrantsAnswer,
  KeyGrantsCall,
  KeyGrantsReply,
  KeyMakerActive,
  KeyMakerCall,
  KeyQuota,
  KeyQuotaCall,
  KeyQuotaRefusal,
  OAuthResource,
  RateLimitSpec,
  ResolvedBearer,
  ServeOptions,
  ServerHandle,
} from './surface/server/types.js';
export {
  GROUPS_CLAIM_TOO_LONG,
  NO_MAPPED_GROUP,
  roleFromGroups,
  VIEWER_REFUSAL,
} from './base/scope/role.js';
export type { Role, RoleFromGroups, RoleGroups, RoleLevel } from './base/scope/role.js';
export { admitProjectWrite } from './api/project-write-gate.js';
export { assertGrantableScope } from './base/scope/recall-scope.js';
export type { ProjectWriteAnswer, ProjectWriteCall, ProjectWriteGate } from './api/types.js';
// ServeOptions takes a HippoStore; the rest of the store contract is on hippo-memory/store-kit.
export type { HippoStore } from './base/ports/store-index.js';
// What a caller sets as Context.detached to keep the embeds a call hands off.
export type { DetachedWork } from './domain/search/detached-work.js';
// An add-on route replies 4xx with HttpError, renders the prompt hook elsewhere with
// promptHookContext, and types its body as JsonValue.
export { HttpError } from './base/errors/http-errors.js';
export type { CallerProject } from './api/prompt-hook.js';
export type { JsonValue } from './base/util/json.js';
// A session-end route stores the turns its caller read from a transcript on the caller's own
// machine; it narrows its Context with store-kit's hasGroup(ctx.store, 'captures') first.
export {
  captureSessionTexts,
  type CaptureContext,
  type SessionCaptureRequest,
  type SessionCaptureResult,
} from './surface/capture/session-texts.js';
// An add-on's install step mints the first admin key into a store folder it names, which `hippo
// auth create` cannot reach.
export type { AuthCreateOptions, AuthCreateResult };
export { ownerOrSubject } from './api/index.js';
// A route that writes for a session binds it to the caller's owner first.
export { bindSessionOwner } from './api/auth/session-owners.js';
// An add-on route that hands a session's work to another person keeps the scope of what the session read.
export { captureScope, notePrivateRead, notesBehind } from './api/private-reads.js';
// A hook route for a caller on another machine: each call binds the session, then writes under the
// caller's owner and project.
export {
  preCompactForCaller,
  type CallerHookOutput,
  type CallerPreCompactRequest,
} from './surface/capture/pre-compact-caller.js';
export {
  compactResumeForCaller,
  type CallerCompactResumeRequest,
} from './surface/capture/compact-resume-caller.js';
export {
  saveCompactionItemsForCaller,
  type CallerItemsRequest,
  type CallerItemsResult,
} from './surface/capture/compaction-items-caller.js';
export {
  captureFailureForCaller,
  type CallerFailureRequest,
  type CallerFailureResult,
} from './surface/capture/failure-caller.js';
export {
  sessionEndHandoffForCaller,
  type CallerEvidence,
  type CallerSessionEndRequest,
  type CallerSessionEndResult,
} from './surface/capture/session-end-caller.js';
export type { WorkingState } from './base/session/working-state.js';
