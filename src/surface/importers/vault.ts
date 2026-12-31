import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createMemory, MemoryEntry } from '../../base/memory/entry.js';
import { remember, rawArchive, isPrivateScope, type Context } from '../../api/index.js';
import type { ContextWith } from '../../api/types.js';
import type { StoreWith } from '../../base/ports/store.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { assertClientScope } from '../../base/scope/recall-scope.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { loadConfig } from '../../host/config-file.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import { markZeroBytes } from '../../base/util/zero-byte.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { readTextFile } from '../../host/json-file.js';
import { FILE_MARKS } from '../../base/util/trust-tags.js';
import { type ImportResult, type ImportOptions } from './core.js';
import {
  splitMarkdownFrontmatter,
  frontmatterList,
  parseWikilinks,
  collectMarkdownFiles,
} from './markdown-parse.js';
import { realpathOrResolve } from '../../host/real-path.js';
import type { InfraPorts } from '../../base/ports/infra.js';

// K1 vault importer (markdown-vault FOLDER -> kind='raw' memories), following the connector pattern
// (src/surface/connectors/slack|github). A changed note appends a new raw row after rawArchive of
// the old one; NEVER `supersede` a raw row (it yields 'distilled' and escapes the deletion rescan).

/** The store a vault import writes to, and the batch whose store a dry run's guard probes share;
 * a composition root builds it. */
export interface VaultTarget {
  readonly store: StoreWith<'rejections'>;
  readonly batch: <T>(run: (store: StoreWith<'rejections'>) => Promise<T>) => Promise<T>;
  readonly infra: InfraPorts;
}

/** Import a markdown vault FOLDER as `kind='raw'` memories. NOT re-entrant: idempotency rests on
 * the in-memory `existing` Map loaded once, so two concurrent runs over one vault can
 * double-insert. */
export async function importVaultInto(
  folderPath: string,
  options: ImportOptions,
  target: VaultTarget,
): Promise<ImportResult> {
  const hippoRoot = options.hippoRoot;
  const identity = vaultIdentityOrThrow(options);
  if (options.global) {
    // The raw-archive path is tenant-local, so global mode would put raw vault rows in the wrong
    // store; reject for SDK callers too, not only the CLI.
    throw new Error('importVault does not support global mode (raw rows are tenant-local).');
  }

  // Self-store no-op guard: MUST run before the existing-rows load and the deletion-sync. If the
  // vault IS (or sits inside) the store, an empty scan looks like "every note deleted" and
  // deletion-sync would irreversibly archive every live row, so do nothing. Canonicalize both paths
  // (realpath) to catch aliased paths.
  const resolvedStore = realpathOrResolve(hippoRoot);
  const resolvedFolder = realpathOrResolve(folderPath);
  if (resolvedFolder === resolvedStore || resolvedFolder.startsWith(resolvedStore + path.sep)) {
    return { total: 0, imported: 0, skipped: 0, rejected: 0, archived: 0, entries: [] };
  }
  return syncVaultFolder(folderPath, options, target, identity);
}

function vaultContext(
  hippoRoot: string,
  tenantId: string,
  { store, infra }: VaultTarget,
): ContextWith<'rejections'> {
  return {
    tenantId,
    // Process-local actor; the vault importer is a CLI/SDK ingestion path, not a bearer-authed
    // request. rawArchive / remember thread this into audit.
    actor: { subject: 'connector:vault', role: 'admin' },
    store,
    config: loadConfig(hippoRoot),
    infra,
  };
}

async function syncVaultFolder(
  folderPath: string,
  options: ImportOptions,
  target: VaultTarget,
  { vaultName, scope }: VaultIdentity,
): Promise<ImportResult> {
  const hippoRoot = options.hippoRoot;
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  const extraTags = options.extraTags ?? [];
  const dryRun = options.dryRun ?? false;

  const ctx = vaultContext(hippoRoot, tenantId, target);
  const existing = await loadVaultRows(ctx, vaultName);
  const relpaths = collectMarkdownFiles(folderPath, hippoRoot);
  // An unmounted drive or a wrong path lists no notes, and would archive the whole vault.
  if (relpaths.length === 0 && existing.size > 0) {
    throw new Error(
      `${folderPath} holds no markdown notes, but the store holds ${existing.size} from vault '${vaultName}'. ` +
        `Nothing was archived. If you emptied the vault, remove its notes with hippo forget <id> --archive ` +
        `--reason "vault emptied".`,
    );
  }
  const tally = emptyVaultTally();
  const baseHalfLifeDays = ctx.config.defaultHalfLifeDays;
  const seen = new Set<string>();

  const run: VaultImportRun = {
    ctx,
    folderPath,
    vaultName,
    scope,
    extraTags,
    dryRun,
    existing,
    seen,
    baseHalfLifeDays,
    tally,
  };
  await importVaultNotes(run, relpaths, target.batch);

  await archiveVanishedNotes(run);

  return { ...tally };
}

function emptyVaultTally(): VaultTally {
  return {
    total: 0,
    imported: 0,
    skipped: 0,
    rejected: 0,
    archived: 0,
    keptRows: [],
    redacted: 0,
    entries: [],
  };
}

async function importVaultNotes(
  run: VaultImportRun,
  relpaths: string[],
  batch: VaultTarget['batch'],
): Promise<void> {
  const importNotes = async (into: VaultImportRun): Promise<void> => {
    for (const relpath of relpaths) await importVaultNote(into, relpath);
  };
  // A dry run probes the rejection guard once per changed note; one batch lets every probe share a
  // handle.
  if (run.dryRun) await batch((store) => importNotes({ ...run, ctx: { ...run.ctx, store } }));
  else await importNotes(run);
}

async function archiveVanishedNotes(run: VaultImportRun): Promise<void> {
  // Deletion-sync: an artifactRef in the Map but not seen this run vanished from the source, so
  // archive its raw row. Per-file rawArchive, no outer SAVEPOINT: there is no cross-file
  // idempotency row to commit atomically.
  for (const [artifactRef, rows] of run.existing) {
    if (!run.seen.has(artifactRef)) await archivePriors(run, rows, `source_deleted:${artifactRef}`);
  }
}

interface VaultTally {
  total: number;
  imported: number;
  skipped: number;
  rejected: number;
  archived: number;
  keptRows: string[];
  redacted: number;
  entries: MemoryEntry[];
}

interface VaultImportRun {
  ctx: ContextWith<'rejections'>;
  folderPath: string;
  vaultName: string;
  scope: string | null;
  extraTags: string[];
  dryRun: boolean;
  existing: Map<string, MemoryEntry[]>;
  seen: Set<string>;
  baseHalfLifeDays: number;
  tally: VaultTally;
}

interface VaultIdentity {
  vaultName: string;
  scope: string | null;
}

function vaultIdentityOrThrow(options: ImportOptions): VaultIdentity {
  // The vault NAME keys the destructive deletion-sync, so it must be explicit: defaulting to the
  // folder basename made two vaults sharing a basename collide on the same `vault:<name>:*` prefix
  // and the sync archived the first one's rows.
  const vaultName = options.name?.trim();
  if (!vaultName) {
    throw new Error(
      'importVault requires an explicit vault name (options.name): it is the identity key for source-deletion sync and must not be inferred from the folder ' +
        'basename.',
    );
  }
  if (vaultName.includes(':')) {
    // ':' delimits the artifactRef (vault:<name>:<relpath>); a name containing it lets another
    // vault's prefix scan over-match and archive its rows.
    throw new Error(`vault name must not contain ':' (artifactRef delimiter): ${vaultName}`);
  }
  const scope = options.scope ?? null;
  // Privacy guard: recall only default-denies scopes shaped `<source>:private:*` (isPrivateScope in
  // src/base/scope/recall-scope.ts), so a bare `private` alias would be returned to no-scope
  // callers. Reject any scope naming a `private` segment that is not a valid `<source>:private:*`.
  assertClientScope(scope);
  if (scope !== null && scope.split(':').includes('private') && !isPrivateScope(scope)) {
    throw new Error(
      `vault scope '${scope}' is not recognized as private by recall (only '<source>:private:*' scopes are default-denied). ` +
        `Use a source-prefixed scope such as 'vault:private:${vaultName}'.`,
    );
  }
  return { vaultName, scope };
}

async function loadVaultRows(ctx: Context, vaultName: string): Promise<Map<string, MemoryEntry[]>> {
  // One load serves both per-file idempotency and the deletion diff.
  const under = {
    tenantId: ctx.tenantId,
    kinds: ['raw'],
    artifactRefPrefix: `vault:${vaultName}:`,
  } as const;
  const rows = await readAll((after?: EntryCursor) =>
    ctx.store.entriesWhere(under, { limit: READ_PAGE_ROWS, after }),
  );
  // Every live row per artifactRef (more than one only after a concurrent double-insert), because a
  // later changed or deletion pass must archive them all or older raw vault content stays
  // searchable.
  const existing = new Map<string, MemoryEntry[]>();
  for (const row of rows) {
    if (row.artifactRef === null) continue;
    const bucket = existing.get(row.artifactRef);
    if (bucket) bucket.push(row);
    else existing.set(row.artifactRef, [row]);
  }
  return existing;
}

async function importVaultNote(run: VaultImportRun, relpath: string): Promise<void> {
  const { tally } = run;
  tally.total++;
  const artifactRef = `vault:${run.vaultName}:${relpath}`;
  run.seen.add(artifactRef);

  // The content hash covers the RAW file bytes (deterministic, no Date/random) so frontmatter edits
  // are idempotent like body edits.
  const rawFileContent = readVaultNote(run, relpath);
  if (rawFileContent === null) return;
  const hash = createHash('sha256').update(rawFileContent).digest('hex');
  const hashTag = `content-hash:${hash}`;

  // Load every live raw row for this ref (>1 only after a concurrent double-insert); decide
  // idempotency below, once the full tag set is built.
  const priors = run.existing.get(artifactRef) ?? [];

  const { fm, body } = splitMarkdownFrontmatter(markZeroBytes(rawFileContent));

  // Empty or frontmatter-only note: nothing storable, and the content was deleted at source, so
  // archive prior rows (the old body must not stay searchable) and skip the write. Safe because
  // remember() is skipped, so there is no archive-then-throw hazard; the note stays in `seen` so
  // deletion-sync skips it.
  if (body.trim().length < 3) {
    await archivePriors(run, priors, `emptied:${artifactRef}`);
    tally.skipped++;
    return;
  }

  const tags = vaultNoteTags(run, hashTag, fm, body);
  if (vaultEnvelopeUnchanged(priors, tags, run.scope)) {
    tally.skipped++;
    return;
  }
  const marked = [...new Set([...tags, ...FILE_MARKS])];
  await writeChangedNote({ run, artifactRef, priors, body, tags: marked });
}

interface WriteChangedNoteOptions {
  readonly run: VaultImportRun;
  readonly artifactRef: string;
  readonly priors: MemoryEntry[];
  readonly body: string;
  readonly tags: string[];
}

async function writeChangedNote({
  run,
  artifactRef,
  priors,
  body,
  tags,
}: WriteChangedNoteOptions): Promise<void> {
  const { ctx, tally } = run;
  // Changed file: archive EVERY old raw row for this ref (>1 only after a concurrent
  // double-insert), then append the new one; NEVER supersede. rawArchive commits before remember()
  // runs, so no double-live row; a crash between them self-heals on the next import.
  await archivePriors(run, priors, `changed:${artifactRef}`);

  // remember() owns the write; the `echo` from createMemory only fills the ImportResult, with its
  // id reconciled to the row that landed.
  const content = vetSecrets(body).content;
  const echo = createMemory(
    content,
    {
      kind: 'raw',
      tags,
      scope: run.scope,
      owner: 'agent:vault-import',
      artifactRef: artifactRef,
      tenantId: ctx.tenantId,
      baseHalfLifeDays: run.baseHalfLifeDays,
    },
    ctx.infra.clock(),
  );
  if (!(await storeVaultNote({ run, echo, content, tags, artifactRef }))) {
    tally.rejected++;
    return;
  }
  tally.entries.push(echo);
  tally.imported++;
  if (content !== body) tally.redacted++;
}

function readVaultNote(run: VaultImportRun, relpath: string): string | null {
  try {
    return readTextFile(path.join(run.folderPath, relpath));
  } catch (err) {
    // One unreadable note (gone since the listing, or a transient
    // IO error) must not abort the import; a re-run picks it up.
    log.warnThenDebug(
      'vault-note-skipped',
      `vault note skipped: ${relpath}: ${errorMessage(err)}`,
      {
        folder: run.folderPath,
        ...errorFields(err),
      },
    );
    run.tally.skipped++;
    return null;
  }
}

async function archivePriors(
  run: VaultImportRun,
  priors: readonly { id: string }[],
  reason: string,
): Promise<void> {
  for (const p of priors) {
    run.tally.archived++; // count the would-be archive even in dryRun (true preview)
    if (run.dryRun) continue;
    // A note that is gone may only have a new name.
    const { keptRows = [] } = await rawArchive(run.ctx, p.id, reason, { unasked: true });
    run.tally.keptRows.push(...keptRows);
  }
}

function vaultNoteTags(
  run: VaultImportRun,
  hashTag: string,
  fm: Record<string, string>,
  body: string,
): string[] {
  // Build the FULL tag envelope before the idempotency decision, de-duplicated and order-preserving
  // (createMemory stores tags verbatim).
  const frontmatterTags = [
    ...frontmatterList(fm['tags']),
    ...frontmatterList(fm['aliases']).map((a) => `alias:${a}`),
  ];
  const wikilinkTags = parseWikilinks(body).map((t) => `wikilink-candidate:${t}`);
  return Array.from(
    new Set([
      'source:vault',
      `vault:${run.vaultName}`,
      hashTag,
      ...frontmatterTags,
      ...wikilinkTags,
      ...run.extraTags,
    ]),
  );
}

function vaultEnvelopeUnchanged(
  priors: MemoryEntry[],
  tags: string[],
  scope: string | null,
): boolean {
  // Unchanged iff EVERY live raw row carries the EXACT same tag set AND scope; comparing the
  // complete envelope (not hash plus a subset) catches scope, added and removed tags. `length > 0`
  // guards a never-seen file; archiving all priors on a mismatch also clears concurrent
  // double-inserts.
  // The file marks stay out of it, so a note that an older release imported is unchanged.
  const unmarked = (all: string[]) => all.filter((t) => !FILE_MARKS.includes(t));
  const wantTags = new Set(unmarked(tags));
  return (
    priors.length > 0 &&
    priors.every((p) => {
      if ((p.scope ?? null) !== scope) return false;
      const priorTags = unmarked(p.tags);
      return priorTags.length === wantTags.size && priorTags.every((t) => wantTags.has(t));
    })
  );
}

interface StoreVaultNoteOptions {
  readonly run: VaultImportRun;
  readonly echo: MemoryEntry;
  readonly content: string;
  readonly tags: string[];
  readonly artifactRef: string;
}

/** Returns false when the rejection guard refuses the note; any other error propagates. */
async function storeVaultNote({
  run,
  echo,
  content,
  tags,
  artifactRef,
}: StoreVaultNoteOptions): Promise<boolean> {
  // A dry run writes nothing; it asks the guard remember() uses, so its `rejected` count matches
  // what a real run would refuse.
  if (run.dryRun) {
    const [refused] = await run.ctx.store.rejections.refusedAmong([
      { tenantId: run.ctx.tenantId, entryId: echo.id, content: echo.content },
    ]);
    return !refused;
  }
  try {
    // A rejected note must not stop the scan or the deletion sync. Its priors are archived by now,
    // so a rerun meets the same refusal and counts it again.
    const result = await remember(run.ctx, {
      content,
      kind: 'raw',
      artifactRef,
      owner: 'agent:vault-import',
      scope: run.scope ?? undefined,
      tags,
      local: { importer: true },
    });
    echo.id = result.id;
    return true;
  } catch (err) {
    if (err instanceof RejectedValueError) return false;
    throw err;
  }
}
