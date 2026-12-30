// The connector groups of the store port and the rows they read and write.
import type {
  EntryWrite,
  RawArchive,
  RemovedRows,
  SupersedeWrite,
  UnaskedRemoval,
} from './entry-writes.js';
import type { MethodEffects } from './effects.js';

/** What a connector delivery reads and writes beside connectorWrites, one method family per
 * concept: the event log, delivery holds, tenant routing, dead letters, backfill cursors and the
 * Slack workspace registry. */
export interface ConnectorEvents {
  /** The log row of the event's key, in its connector's own key space. With `artifact`, an event
   * not logged yet also names the raw rows the tenant holds for the artifact, read on the same
   * handle; never another tenant's row. */
  eventRecord(event: ConnectorEvent, artifact?: ArtifactLookup): Promise<ConnectorEventRecord>;
  /** A logged event answers `duplicate` and changes nothing; else the event is logged with no
   * memory. With `deleted`, one transaction first archives every raw row of the artifact
   * but `keepIds` (archive_raw row each, under `actor`) and the log row names the first; one failed archive
   * undoes all and the log row. No reach check. */
  markEventSeen(event: ConnectorEvent, deleted?: ArtifactDeletion): Promise<EventMarked>;
  /** Holds a signed delivery's key from `nowMs` for `ttlMs`; false when a hold on it has not run
   * out. A hold outlives a restart and covers every process on the store. Use it for a delivery that
   * writes nothing, and for one that writes when the store sets no `heldWrites`. */
  claimDelivery(claim: DeliveryClaim): Promise<boolean>;
  /** Frees a hold whose delivery failed, so the sender's retry gets through. Core calls it for a
   * store that sets no `heldWrites`. */
  releaseDelivery(connector: ConnectorEvent['connector'], key: string): Promise<void>;
  /** The tenant the connector's routing rows name for the query, else how many rows a match
   * could have come from. */
  route(query: RouteQuery): Promise<TenantRoute>;
  /** Appends the row and answers its id. */
  parkDeadLetter(letter: ConnectorDeadLetter): Promise<number>;
  /** The tenant's newest `limit` rows in one queue, oldest first; with `id`, that row alone.
   * Another tenant's row reads as absent. */
  deadLetters<C extends DeadLetterConnector>(
    connector: C,
    tenantId: string,
    which: DeadLetterQuery,
  ): Promise<DeadLetterRows[C][]>;
  /** Adds one to the tenant's row retry count and stamps its retry time; another tenant's row is
   * left alone. */
  markDeadLetterRetried(
    connector: DeadLetterConnector,
    tenantId: string,
    id: number,
  ): Promise<void>;
  /** The backfill position saved under the key, or null before the first save. */
  cursor(key: CursorKey): Promise<string | null>;
  /** With `keepSaved`, a position already saved stays, so a first run's `--since` seeds only
   * what no run saved. */
  saveCursor(key: CursorKey, value: string, opts?: { readonly keepSaved?: boolean }): Promise<void>;
  slackWorkspaces(): Promise<SlackWorkspace[]>;
  /** Maps the team to the tenant, replacing any mapping it had. */
  registerSlackWorkspace(teamId: string, tenantId: string): Promise<SlackWorkspace>;
  /** False when the team had no mapping. */
  removeSlackWorkspace(teamId: string): Promise<boolean>;
  /** Gives the channel's rows the scope Slack answered, held and faded ones too; answers how many moved.
   * Public opens each row under the channel's private scope; not public closes the channel's rows and
   * each open row made from them. One transaction. Optional: a store that never saved a private channel
   * as public has nothing to move. */
  setChannelScope?(channel: SlackChannel, isPublic: boolean): Promise<number>;
}

export interface SlackChannel {
  readonly tenantId: string;
  readonly channelId: string;
}

/** What each ConnectorEvents method does to the store; every adapter honours it. */
export const CONNECTOR_EVENTS_EFFECTS = {
  eventRecord: 'read',
  markEventSeen: 'write',
  claimDelivery: 'write',
  releaseDelivery: 'write',
  route: 'read',
  parkDeadLetter: 'write',
  deadLetters: 'read',
  markDeadLetterRetried: 'write',
  cursor: 'read',
  saveCursor: 'write',
  slackWorkspaces: 'read',
  registerSlackWorkspace: 'write',
  removeSlackWorkspace: 'write',
  setChannelScope: 'write',
} as const satisfies MethodEffects<ConnectorEvents>;

/** The source event a connector's write answers, by the source's own key. The store logs each
 * key once per connector, across every tenant. */
export type ConnectorEvent =
  | { readonly connector: 'slack'; readonly eventId: string }
  | {
      readonly connector: 'github';
      readonly idempotencyKey: string;
      readonly deliveryId: string;
      readonly eventName: string;
    };

/** One signed delivery to hold, by the key its connector signs: Slack's signature, GitHub's body
 * signature. */
export interface DeliveryClaim {
  readonly connector: ConnectorEvent['connector'];
  readonly key: string;
  readonly nowMs: number;
  readonly ttlMs: number;
}

/** What the event log holds for one event's key; `memoryId` is null for an event logged with no
 * memory. An unlogged event read with an artifact carries the tenant's first raw row for it as
 * `memoryId`, null when it holds none, and all of them as `rowIds`. */
export type ConnectorEventRecord =
  | {
      readonly seen: false;
      readonly memoryId?: string | null;
      readonly rowIds?: readonly string[];
    }
  | { readonly seen: true; readonly memoryId: string | null };

/** The artifact a deletion event names, in the tenant whose rows it may archive. */
export interface ArtifactLookup {
  readonly artifactRef: string;
  /** The github.com-form ref a GHES item was stored under before refs carried the host; also matched. */
  readonly legacyArtifactRef?: string;
  /** Further refs an earlier version stored the artifact under; also matched. */
  readonly otherArtifactRefs?: readonly string[];
  /** Also the artifacts stored under `<ref>/comment/`. */
  readonly includeComments?: boolean;
  readonly tenantId: string;
}

/** `unasked` for an edit at the source, which deletes the old text but no message. */
export interface ArtifactDeletion extends ArtifactLookup, UnaskedRemoval {
  /** Raw rows of the artifact to leave alone: the text that recall shows while the new one waits. */
  readonly keepIds?: readonly string[];
  readonly actor: string;
  readonly reason: string;
}

/** `archived` counts the raw rows a deletion archived. */
export interface EventMarked {
  readonly duplicate: boolean;
  readonly archived: number;
  /** The rows that went, so a caller can remove their copies in the global store. */
  readonly removed?: RemovedRows;
}

// Tenant routing

/** A webhook's routing key: a Slack team, or a GitHub installation, else its repository. */
export type RouteQuery =
  | { readonly connector: 'slack'; readonly teamId: string }
  | {
      readonly connector: 'github';
      readonly installationId?: string | null;
      readonly repoFullName?: string | null;
    };

/** `routes` counts the rows a match could have come from: Slack's workspaces, GitHub's
 * installations when one is named, else its installations and repositories. None is a
 * single-tenant install. */
export type TenantRoute =
  | { readonly tenantId: string }
  | { readonly tenantId: null; readonly routes: number };

/** One payload a webhook could not use, already redacted, for the dead-letter queue of its
 * connector. */
export type ConnectorDeadLetter =
  | ({ readonly connector: 'slack' } & SlackDlqInsert)
  | ({ readonly connector: 'github' } & GitHubDlqInsert);

/** One row to park; the two Slack-only columns are stored NULL when left out. */
export interface SlackDlqInsert {
  tenantId: string;
  teamId?: string | null;
  rawPayload: string;
  error: string;
  bucket: SlackDlqBucket;
  signature: string | null;
  slackTimestamp?: string | null;
}

// Dead-letter queue

export type SlackDlqBucket = 'parse_error' | 'unroutable' | 'signature_fail';

/** One github_dlq row to write, already redacted by the caller; the four GitHub-only columns are
 * stored NULL when left out. */
export interface GitHubDlqInsert {
  tenantId: string;
  rawPayload: string;
  error: string;
  eventName?: string | null;
  deliveryId?: string | null;
  signature: string | null;
  installationId?: string | null;
  repoFullName?: string | null;
  bucket: GitHubDlqBucket;
}

export type GitHubDlqBucket =
  | 'parse_error'
  | 'unroutable'
  | 'signature_failed'
  | 'unhandled'
  | 'host_mismatch';

export type DeadLetterConnector = keyof DeadLetterRows;

/** A page of one queue, or one row by id. */
export type DeadLetterQuery = { readonly limit: number } | { readonly id: number };

export interface DeadLetterRows {
  readonly slack: SlackDlqItem;
  readonly github: GitHubDlqItem;
}

export interface SlackDlqItem {
  id: number;
  tenantId: string;
  teamId: string | null;
  rawPayload: string;
  error: string;
  receivedAt: string;
  retriedAt: string | null;
  bucket: SlackDlqBucket | string;
  retryCount: number;
  signature: string | null;
  slackTimestamp: string | null;
}

export interface GitHubDlqItem {
  id: number;
  tenantId: string;
  rawPayload: string;
  error: string;
  eventName: string | null;
  deliveryId: string | null;
  signature: string | null;
  installationId: string | null;
  repoFullName: string | null;
  retryCount: number;
  receivedAt: string;
  retriedAt: string | null;
  bucket: GitHubDlqBucket | string;
}

// Backfill cursors

/** The three GitHub streams a backfill drains, each with its own high-water mark. */
export type GitHubStream = 'issues' | 'issueComments' | 'prReviewComments';

/** Where a backfill resumes: a Slack channel's newest timestamp, or one GitHub stream's
 * high-water mark. */
export type CursorKey =
  | { readonly connector: 'slack'; readonly tenantId: string; readonly channelId: string }
  | {
      readonly connector: 'github';
      readonly tenantId: string;
      readonly repo: string;
      readonly stream: GitHubStream;
    };

export interface SlackWorkspace {
  teamId: string;
  tenantId: string;
  addedAt: string; // ISO timestamp
}

/** Writes with the rows that must commit with them: the event log row that turns a redelivery into a no-op, and
 * the review record of a held row. */
export interface ConnectorWrites {
  /** entryWrites.writeEntry plus, in its transaction: with `quarantine`, one pending record and
   * quarantine row; with `event`, one log row. All commit or none. A key logged before resolves
   * 'duplicate' and stores nothing (never a rejection); every other refusal is writeEntry's own,
   * decided first. */
  writeConnectorEntry(write: ConnectorWrite): Promise<ConnectorWriteOutcome>;
  /** entryWrites.archiveRaw plus, in its transaction, one log row for `event` naming the
   * archived id, so a redelivery finds it logged; a failed log write undoes the archive. A key
   * logged before keeps its row and does not stop the archive. Reach and every rejection are
   * archiveRaw's own. */
  archiveConnectorEntry(archive: ConnectorArchive): Promise<string>;
  /** entryWrites.supersede with the successor held: in its transaction, one pending record and quarantine row
   * for the successor, whose entry already carries its quarantine scope. Reach, the old row's checks and every
   * refusal are supersede's own; a refusal writes no record. Optional: a store without it keeps a flagged
   * supersede framed, tagged and in its scope, as a store with no review queue does. */
  supersedeHeld?(write: HeldSupersede): Promise<void>;
}

/** What each ConnectorWrites method does to the store; every adapter honours it. */
export const CONNECTOR_WRITES_EFFECTS = {
  writeConnectorEntry: 'write',
  archiveConnectorEntry: 'write',
  supersedeHeld: 'write',
} as const satisfies MethodEffects<ConnectorWrites>;

/** An entry a connector brings in, or a member's write held for review. `quarantine` is the review record, whose
 * entry already carries its quarantine scope. */
export interface ConnectorWrite extends EntryWrite {
  readonly event?: ConnectorEvent;
  readonly quarantine?: { readonly originalScope: string | null; readonly reason: string };
}

/** A member's supersede whose successor waits for review; `quarantine` is its review record. */
export interface HeldSupersede extends SupersedeWrite {
  readonly quarantine: NonNullable<ConnectorWrite['quarantine']>;
}

/** 'duplicate': the event's key was logged before; `memoryId` is the id its log row holds, null
 * for an event logged with no memory. */
export type ConnectorWriteOutcome =
  | { readonly outcome: 'written' }
  | { readonly outcome: 'duplicate'; readonly memoryId: string | null };

export interface ConnectorArchive extends RawArchive {
  readonly event: ConnectorEvent;
}

/** The four connector writes with a required `claim`, each with the same answer as its plain twin.
 * The claim adds one thing: the hold is taken in the write's own transaction. A held key rejects
 * with DeliveryHeldError and writes nothing; a write that fails leaves no hold; a 'duplicate' still
 * takes the hold. The plain twin's own refusals come first. */
export interface HeldWrites {
  /** ConnectorWrites.writeConnectorEntry. */
  writeConnectorEntry(write: ConnectorWrite, claim: DeliveryClaim): Promise<ConnectorWriteOutcome>;
  /** ConnectorWrites.archiveConnectorEntry. */
  archiveConnectorEntry(archive: ConnectorArchive, claim: DeliveryClaim): Promise<string>;
  /** ConnectorEvents.markEventSeen. */
  markEventSeen(
    event: ConnectorEvent,
    deleted: ArtifactDeletion | undefined,
    claim: DeliveryClaim,
  ): Promise<EventMarked>;
  /** ConnectorEvents.parkDeadLetter. */
  parkDeadLetter(letter: ConnectorDeadLetter, claim: DeliveryClaim): Promise<number>;
}

/** What each HeldWrites method does to the store; every adapter honours it. */
export const HELD_WRITES_EFFECTS = {
  writeConnectorEntry: 'write',
  archiveConnectorEntry: 'write',
  markEventSeen: 'write',
  parkDeadLetter: 'write',
} as const satisfies MethodEffects<HeldWrites>;
