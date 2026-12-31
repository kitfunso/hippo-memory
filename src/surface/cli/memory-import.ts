// `hippo import`: bring memories in from a file, an agent's memory folder or a vault.

import * as fs from 'node:fs';
import { isJsonObject } from '../../base/util/json.js';
import { tryReadJsonFile } from '../../host/json-file.js';
import { isInitialized } from '../../host/project-identity.js';
import { embedCoverage, memoryEmbedMissing } from '../../api/embeddings.js';
import { importAtSessionEnd, importForStore } from '../../api/agent-memories.js';
import { detailLines } from '../../base/memory/agent-memory-report.js';
import { withoutCaptureTags } from '../../base/memory/entry.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import {
  importChatGPTInto,
  importClaudeInto,
  importCursorInto,
  importGenericFileInto,
} from '../importers/sources.js';
import { importMarkdownInto } from '../importers/markdown.js';
import { importVaultInto } from '../importers/vault.js';
import type { putBackProject } from '../../api/objects/project-removal.js';
import type { ImportOptions, ImportResult, TargetedImport } from '../importers/core.js';
import {
  cliApiContext,
  cliImportBatch,
  cliInitGlobal,
  cliInfra,
  cliStore,
  cliStoreBatch,
  cliSyncOptions,
  type CliContext,
  cliMachine,
} from './api-context.js';
import { printError } from './output.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { requireInit } from './shared.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  hasFlag,
  stringFlag,
  stringFlagOrExit,
  stringListFlag,
} from './flag-values.js';
import { CONTENT_PREVIEW_CHARS } from '../../base/util/token-text.js';
import { fail } from './exit.js';
import { cliGlobalRoot } from './cli-global.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';

const MAX_ENTRIES_SHOWN = 10;

/** The rows are saved either way; a failed backfill only delays vectors, so it warns with how
 * many wait and the command that finishes them. */
async function warnBackfillFailed<E>(ctx: CliContext, embedCommand: string, err: E): Promise<void> {
  let waiting: string;
  try {
    const { memories, embedded } = await embedCoverage(ctx);
    waiting = String(memories - embedded);
  } catch (countErr) {
    waiting = `an unknown number of (count failed: ${errorMessage(countErr)})`;
  }
  log.warn(
    `import: embedding backfill failed (${errorMessage(err)}); ${waiting} rows have no vector; ` +
      `run '${embedCommand}' to backfill`,
    errorFields(err),
  );
}

/** Batch-embeds freshly imported rows before the command returns, since the command's store
 * runtime closes then. */
async function backfillVectors(ctx: CliContext, embedCommand: string): Promise<void> {
  try {
    await memoryEmbedMissing(ctx);
  } catch (err) {
    await warnBackfillFailed(ctx, embedCommand, err);
  }
}

function warnRedacted(count: number | undefined): void {
  if (count) {
    const noun = count === 1 ? 'entry' : 'entries';
    printError(
      `Warning: secret-shaped text was redacted from ${count} imported ${noun} before storing`,
    );
  }
}

export async function handleImport({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const useGlobal = boolFlag(flags, 'global');
  const dryRun = boolFlag(flags, 'dry-run');
  const extraTags = withoutCaptureTags(stringListFlag(flags, 'tag') ?? []);

  const targetRoot = useGlobal ? cliGlobalRoot() : hippoRoot;

  if (boolFlag(flags, 'agents')) {
    return await importAgentMemories(hippoRoot, tenantId, { useGlobal, dryRun });
  }

  if (!useGlobal) requireInit(hippoRoot);
  await importIntoStore({
    hippoRoot,
    tenantId,
    targetRoot,
    args,
    flags,
    useGlobal,
    dryRun,
    extraTags,
  });
}

interface ImportRun {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly targetRoot: string;
  readonly args: string[];
  readonly flags: CliFlags;
  readonly useGlobal: boolean;
  readonly dryRun: boolean;
  readonly extraTags: string[];
}

/** A vault folder or one file, written to the store `--global` picked. */
async function importIntoStore(run: ImportRun): Promise<void> {
  const { hippoRoot, tenantId, targetRoot, args, flags, useGlobal, dryRun, extraTags } = run;
  const importOptions: TargetedImport = {
    dryRun,
    global: useGlobal,
    extraTags,
    hippoRoot,
    tenantId,
    noPins: boolFlag(flags, 'no-pins'),
    target: { root: targetRoot, batch: cliImportBatch(targetRoot), clock: cliInfra().clock },
  };

  // Vault import is a FOLDER importer that dispatches apart from the single-file slot below; it
  // writes through tenant-scoped api calls, so the tenant is resolved and passed through. --global
  // is unsupported (the connector raw-archive path is tenant-local).
  const vault = stringFlagOrExit(flags, 'vault');
  if (vault) {
    return await importVaultFolder({
      hippoRoot,
      tenantId,
      folderPath: vault,
      flags,
      importOptions,
      useGlobal,
      dryRun,
    });
  }
  await importFromFile(targetRoot, args, flags, { importOptions, useGlobal, dryRun, tenantId });
}

type FileImporter = (fp: string, opts: TargetedImport) => ReturnType<typeof importChatGPTInto>;

interface PickedImporter {
  filePath: string | undefined;
  importer: FileImporter | undefined;
  importerName: string;
}

// Determine which importer to use based on flag
function pickImporter(args: string[], flags: CliFlags): PickedImporter {
  if (boolFlag(flags, 'chatgpt')) {
    return {
      filePath: stringFlagOrExit(flags, 'chatgpt'),
      importer: importChatGPTInto,
      importerName: 'ChatGPT',
    };
  }
  if (boolFlag(flags, 'claude')) {
    return {
      filePath: stringFlagOrExit(flags, 'claude'),
      importer: importClaudeInto,
      importerName: 'Claude',
    };
  }
  if (boolFlag(flags, 'cursor')) {
    return {
      filePath: stringFlagOrExit(flags, 'cursor'),
      importer: importCursorInto,
      importerName: 'Cursor',
    };
  }
  if (boolFlag(flags, 'file')) {
    return {
      filePath: stringFlagOrExit(flags, 'file'),
      importer: importGenericFileInto,
      importerName: 'File',
    };
  }
  if (boolFlag(flags, 'markdown')) {
    return {
      filePath: stringFlagOrExit(flags, 'markdown'),
      importer: importMarkdownInto,
      importerName: 'Markdown',
    };
  }
  // Positional: try to auto-detect from extension
  if (args[0]) return { filePath: args[0], importer: importGenericFileInto, importerName: 'File' };
  return { filePath: undefined, importer: undefined, importerName: '' };
}

interface ImportFromFileOptions {
  readonly importOptions: TargetedImport;
  readonly useGlobal: boolean;
  readonly dryRun: boolean;
  readonly tenantId: string;
}

async function importFromFile(
  targetRoot: string,
  args: string[],
  flags: CliFlags,
  options: ImportFromFileOptions,
): Promise<void> {
  const { importOptions, useGlobal, dryRun, tenantId } = options;
  const { filePath, importer, importerName } = pickImporter(args, flags);
  const extra = args.filter((word) => word !== filePath);
  if (extra.length > 0) {
    fail(`hippo import takes one file at a time; not imported: ${extra.join(', ')}`);
  }

  if (!filePath || !importer) {
    fail(
      'Usage: hippo import <--chatgpt|--claude|--cursor|--file|--markdown|--vault> <path>, ' +
        'or hippo import --agents [--dry-run]',
    );
  }

  if (!fs.existsSync(filePath)) {
    fail(`File not found: ${filePath}`);
  }
  if (importer !== importCursorInto && fs.statSync(filePath).isDirectory()) {
    fail(
      `${filePath} is a folder. Give one file, or use hippo import --vault <folder> --name <name>.`,
    );
  }

  if (
    importer === importGenericFileInto &&
    (await restoreProjectFile(targetRoot, filePath, flags, options))
  ) {
    return;
  }
  if (useGlobal) cliInitGlobal();
  const result = await inTurn(targetRoot, dryRun, () => importer(filePath, importOptions));
  const storeLabel = useGlobal ? `global (${cliGlobalRoot()})` : targetRoot;
  printFileImportSummary(result, { importerName, filePath, storeLabel, dryRun });

  // The importers' writeEntry sites don't embed, so the new rows are embedded here in one pass.
  if (!dryRun && result.imported >= 1) {
    await backfillVectors(
      cliApiContext(targetRoot, tenantId),
      useGlobal ? 'hippo embed --global' : 'hippo embed',
    );
  }
}

async function restoreProjectFile(
  root: string,
  path: string,
  flags: CliFlags,
  { tenantId, dryRun }: ImportFromFileOptions,
): Promise<boolean> {
  const file = tryReadJsonFile(path);
  if (!isJsonObject(file) || file.hippo !== 'removed-project') return false;
  const { isRemovalFile, UNPROVEN_REMOVAL } =
    await import('../../base/ports/store/project-removal.js');
  if (!isRemovalFile(file) || !isInitialized(root)) fail(UNPROVEN_REMOVAL);
  for (const flag of ['tag', 'no-pins']) {
    if (hasFlag(flags, flag)) {
      fail(`Cannot use --${flag} with a project removal file. Nothing was changed.`);
    }
  }
  const { putBackProject } = await import('../../api/objects/project-removal.js');
  const ctx = cliApiContext(root, tenantId);
  const result = await inTurn(root, dryRun, () => putBackProject(ctx, file, dryRun));
  printRestored(file.project, result, dryRun);
  return true;
}

type Restored = Awaited<ReturnType<typeof putBackProject>>;

function printRestored(project: string, result: Restored, dryRun: boolean): void {
  const { notes, copies, already, skipped } = result;
  const noun = (n: number) => (n === 1 ? '1 note' : `${n} notes`);
  const did = dryRun ? 'Would put back' : 'Put back';
  const shared = copies
    ? ` and ${copies} ${copies === 1 ? 'copy' : 'copies'} in the global store`
    : '';
  console.log(`${did} ${noun(notes)} of ${project}${shared}.`);
  if (skipped) {
    console.log(
      `Left out ${noun(skipped)} that ${skipped === 1 ? 'was' : 'were'} forgotten or rejected since.`,
    );
  }
  if (already) console.log(`${noun(already)} ${already === 1 ? 'was' : 'were'} here already.`);
  if (result.holding.length) printHolding(result.holding, dryRun);
}

/** Names by id only: the answer must not show a rejected text again. */
function printHolding(rows: Restored['holding'], dryRun: boolean): void {
  const one = rows.length === 1;
  const noun = one ? '1 note' : `${rows.length} notes`;
  const holds = dryRun ? 'would hold' : one ? 'holds' : 'hold';
  console.log(
    `${noun} ${holds} a text that was rejected since, or ${one ? 'was' : 'were'} made from one.`,
  );
  if (dryRun) return;
  console.log(`To take ${one ? 'the whole note' : 'the whole notes'} out:`);
  for (const { id, faded, global } of rows) {
    const command = faded ? `dormant forget ${id}` : `reject ${id} --reason "rejected before"`;
    console.log(`  hippo ${command}${global ? ' --global' : ''}`);
  }
}

/** Runs an import once no other one writes to the store; a dry run writes nothing, so it never waits. */
async function inTurn<T>(root: string, dryRun: boolean, run: () => T | Promise<T>): Promise<T> {
  if (dryRun) return await run();
  const { oneImportAtATime } = await import('../../host/import-lock.js');
  const onWait = (): void =>
    printError(
      'Another import is running on this store. This one starts when it ends, or after 10 minutes.',
    );
  return await oneImportAtATime(root, run, onWait);
}

interface FileImportSummary {
  readonly importerName: string;
  readonly filePath: string;
  readonly storeLabel: string;
  readonly dryRun: boolean;
}

function printFileImportSummary(
  result: ImportResult,
  { importerName, filePath, storeLabel, dryRun }: FileImportSummary,
): void {
  console.log(`\nImport ${importerName}: ${filePath}`);
  console.log(`  Source entries found:  ${result.total}`);
  console.log(`  Imported:              ${result.imported}`);
  console.log(`  Skipped (dedup/noise): ${result.skipped}`);
  if ((result.rejected ?? 0) > 0) {
    console.log(`  Rejected (tombstoned): ${result.rejected}`);
  }
  warnRedacted(result.redacted);
  if (dryRun) {
    console.log('\n  (dry run - nothing written)');
    if (result.entries.length > 0) {
      console.log('\n  Would import:');
      printPreviews(result.entries.slice(0, MAX_ENTRIES_SHOWN));
      if (result.entries.length > MAX_ENTRIES_SHOWN) {
        console.log(`    ... and ${result.entries.length - MAX_ENTRIES_SHOWN} more`);
      }
    }
  } else {
    console.log(`  Store:                 ${storeLabel}`);
  }
  printPins(result.entries);
}

/** The start of each entry, one a line. */
function printPreviews(entries: ImportResult['entries']): void {
  for (const e of entries) {
    const start = truncateCodePointSafe(e.content.replace(/\s+/g, ' '), CONTENT_PREVIEW_CHARS);
    console.log(`    - ${framedText(e.tags, start)}`);
  }
}

/** Names each pin an export brought, since a pinned note goes into every session. */
function printPins(entries: ImportResult['entries']): void {
  const pins = entries.filter((e) => e.pinned);
  if (pins.length === 0) return;
  const what = pins.length === 1 ? 'stays pinned, as it was' : 'stay pinned, as they were';
  console.log(`\n  ${pins.length} ${what} in the export:`);
  printPreviews(pins);
  console.log('  To import with no pins: --no-pins');
}

async function importAgentMemories(
  hippoRoot: string,
  tenantId: string,
  { useGlobal, dryRun }: { useGlobal: boolean; dryRun: boolean },
): Promise<void> {
  const opts = cliSyncOptions(tenantId, cliMachine(), { dryRun, asked: true });
  // A folder without a store of its own imports as session end would there, so its notes are not
  // hidden.
  const report =
    useGlobal || isInitialized(hippoRoot)
      ? await importForStore(useGlobal ? cliGlobalRoot() : hippoRoot, opts)
      : await importAtSessionEnd(process.cwd(), undefined, opts);
  for (const line of detailLines(report, dryRun)) console.log(line);
  for (const warning of report.warnings) printError(`hippo: agent memories: ${warning}`);
}

interface VaultFolderOptions {
  hippoRoot: string;
  tenantId: string;
  folderPath: string;
  flags: CliFlags;
  importOptions: ImportOptions;
  useGlobal: boolean;
  dryRun: boolean;
}

async function importVaultFolder(options: VaultFolderOptions): Promise<void> {
  const { hippoRoot, tenantId, folderPath, flags, importOptions, useGlobal, dryRun } = options;
  checkVaultArgs(folderPath, flags, useGlobal);
  const vaultOptions: ImportOptions = {
    ...importOptions,
    name: stringFlagOrExit(flags, 'name'),
    scope: stringFlagOrExit(flags, 'scope'),
  };
  const vaultResult = await inTurn(hippoRoot, dryRun, () =>
    importVaultInto(folderPath, vaultOptions, {
      store: cliStore(hippoRoot),
      batch: cliStoreBatch(hippoRoot),
      infra: cliInfra(),
    }),
  );
  const ctx = cliApiContext(hippoRoot, tenantId);
  printVaultSummary(vaultResult, folderPath, ctx, dryRun);
  // Vault rows write through api.remember, which never embeds, so backfill them as the single-file
  // import does.
  if (!dryRun && vaultResult.imported >= 1) await backfillVectors(ctx, 'hippo embed');
}

function checkVaultArgs(folderPath: string, flags: CliFlags, useGlobal: boolean): void {
  if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
    fail(`Vault folder not found (or not a directory): ${folderPath}`);
  }
  if (useGlobal) {
    fail('hippo import --vault does not support --global (raw rows are tenant-local).');
  }
  if (!stringFlag(flags, 'name')?.trim()) {
    // --name keys the destructive source-deletion sync; a folder-basename default lets
    // same-basename vaults clobber each other, and a valueless `--name` (boolean true) would
    // silently import under vault:true:*.
    fail(
      'hippo import --vault requires --name <vault> (a non-empty identity key for source-deletion sync).',
    );
  }
  if (hasFlag(flags, 'scope') && !stringFlag(flags, 'scope')?.trim()) {
    // Same valueless-flag trap: a bare `--scope` must not become scope "true". The example uses the
    // source-prefixed private form, since a bare `private` scope is not treated as private by
    // recall and importVault rejects it.
    fail('hippo import --vault: --scope requires a value (e.g. --scope vault:private:notes).');
  }
}

function printVaultSummary(
  vaultResult: ImportResult,
  folderPath: string,
  ctx: CliContext,
  dryRun: boolean,
): void {
  console.log(`\nImport Vault: ${folderPath}${dryRun ? ' (dry run - no writes)' : ''}`);
  console.log(`  Notes found:           ${vaultResult.total}`);
  console.log(
    `  ${dryRun ? 'Would import:         ' : 'Imported:             '}${vaultResult.imported}`,
  );
  console.log(`  Skipped (unchanged):   ${vaultResult.skipped}`);
  if ((vaultResult.rejected ?? 0) > 0) {
    console.log(`  Rejected (tombstoned): ${vaultResult.rejected}`);
  }
  warnRedacted(vaultResult.redacted);
  console.log(
    `  ${dryRun ? 'Would archive:        ' : 'Archived (removed):   '}${vaultResult.archived ?? 0}`,
  );
  const { keptRows = [] } = vaultResult;
  if (keptRows.length > 0) {
    console.log(`  Memories that stayed:  ${keptRows.join(', ')} (pinned, or edited by a person)`);
  }
  console.log(`  Store:                 ${ctx.hippoRoot}`);
}
