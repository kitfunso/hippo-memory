// The published importers take a folder in their options, so this entry builds the hippo.db store
// each one writes to.
import {
  importEntriesInto,
  importRoot,
  plainChunks,
  type ImportFiles,
  type ImportOptions,
  type ImportResult,
  type TargetedImport,
} from '../surface/importers/core.js';
import * as sources from '../surface/importers/sources.js';
import { importMarkdownInto } from '../surface/importers/markdown.js';
import { importVaultInto, type VaultTarget } from '../surface/importers/vault.js';
import {
  defaultImportFiles,
  defaultStore,
  runStoreBatch,
  runStoreRequest,
} from '../surface/open-store.js';
import { entryInfra } from '../surface/entry-infra.js';
import { evalClock } from '../infra/eval-switches.js';
import { hippoHomeDir } from '../host/agent-homes.js';
import { oneImportAtATime } from '../host/import-lock.js';

function targeted(options: ImportOptions): TargetedImport {
  const root = importRoot(options);
  const globalRoot = hippoHomeDir();
  const batch = <T>(run: (files: ImportFiles) => T): T =>
    runStoreBatch((session) => run(defaultImportFiles(root, { session, globalRoot })));
  return { ...options, target: { root, batch, clock: evalClock() } };
}

/** Given an array of raw text chunks, deduplicate against existing memories, create MemoryEntry objects, write them
 *  (unless dry-run), and return a result. */
export function importEntries(
  chunks: string[],
  source: string,
  tags: string[],
  options: ImportOptions,
): ImportResult {
  return importEntriesInto(plainChunks(chunks), source, tags, targeted(options));
}

export function importChatGPT(filePath: string, options: ImportOptions): ImportResult {
  return sources.importChatGPTInto(filePath, targeted(options));
}

export function importClaude(filePath: string, options: ImportOptions): ImportResult {
  return sources.importClaudeInto(filePath, targeted(options));
}

/** Import `.cursorrules`, one rule file, or a `.cursor/rules` tree of `.mdc` and `.md` rules. */
export function importCursor(sourcePath: string, options: ImportOptions): ImportResult {
  return sources.importCursorInto(sourcePath, targeted(options));
}

export function importGenericFile(filePath: string, options: ImportOptions): ImportResult {
  return sources.importGenericFileInto(filePath, targeted(options));
}

export function importMarkdown(filePath: string, options: ImportOptions): ImportResult {
  return importMarkdownInto(filePath, targeted(options));
}

/** Import a markdown vault FOLDER as `kind='raw'` memories. Two runs into one store take
 * turns, since each reads the stored rows once before it writes. */
export function importVault(folderPath: string, options: ImportOptions): Promise<ImportResult> {
  const globalRoot = hippoHomeDir();
  const batch: VaultTarget['batch'] = (run) =>
    runStoreRequest(
      (session) => run(defaultStore(options.hippoRoot, { session, globalRoot })),
      'cli',
    );
  const run = (): Promise<ImportResult> =>
    importVaultInto(folderPath, options, {
      store: defaultStore(options.hippoRoot, { globalRoot }),
      batch,
      infra: entryInfra(),
    });
  return options.dryRun ? run() : oneImportAtATime(options.hippoRoot, run);
}
export type { ImportResult, ImportOptions } from '../surface/importers/core.js';
