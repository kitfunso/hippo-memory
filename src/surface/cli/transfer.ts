// Verbs that move memories between stores and people: sync, promote, share, peers and export.

import { framedText } from '../../domain/trust/instruction-detect.js';
import * as fs from 'node:fs';
import { isInitialized } from '../../host/project-identity.js';
import { toWire } from '../../base/memory/memory-wire.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import { parseMemoryIdInput } from '../../base/memory/memory-id.js';
import * as api from '../../api/index.js';
import { sharedStoreOf } from '../../api/types.js';
import { memoryGet, memoryList } from '../../api/memories/memories.js';
import { callerProjectOf, pickWrites, type Promoted } from './memory-writes.js';
import { postPromote, reached } from './client.js';
import type { ServerTarget } from './server-flag.js';
import { cliApiContext, cliInfra } from './api-context.js';
import { oneIdArg, requireInit, workingFolder } from './shared.js';
import { errorMessage } from '../../base/util/log.js';
import { fmt } from './print.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  flagValueless,
  numberFlag,
  stringFlagOrExit,
} from './flag-values.js';
import { CONTENT_PREVIEW_CHARS, localDay } from '../../base/util/token-text.js';
import { fail } from './exit.js';
import { plural } from '../../base/util/format.js';
import { cliGlobalRoot } from './cli-global.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';

export async function handleSync({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  requireInit(hippoRoot);

  const ctx = cliApiContext(hippoRoot, tenantId);
  if (!sharedStoreOf(ctx) && !isInitialized(cliGlobalRoot())) {
    console.log('No global store found. Run `hippo init --global` first.');
    return;
  }

  const includeCrossProject = boolFlag(flags, 'cross-project');
  const count = await api.syncFromGlobal(ctx, { includeCrossProject });
  const skipNote = includeCrossProject
    ? ''
    : ' (other-project rows skipped; use --cross-project to include them)';
  console.log(`Synced ${count} global memories into local project.${skipNote}`);
}

export async function handlePromote({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const id = oneIdArg(args);
  if (!id) {
    fail('Please provide a memory ID.');
  }
  const to = stringFlagOrExit(flags, 'to');
  // Read before the local writes: a team member can have no store here.
  const server =
    flags['server'] === undefined
      ? undefined
      : (await import('./server-flag.js')).serverFlag(flags);
  const { globalId, globalStore, originProject, held } = server
    ? await promoteOn(server, id, to)
    : await (await pickWrites(hippoRoot, tenantId)).promote(id, to);
  if (held) {
    console.log(`Held for review as ${globalId}. An admin must approve it.`);
    return;
  }
  if (to !== undefined) {
    fail('this server is too old for --to: it ran a plain promote and held nothing');
  }
  // A row that `hippo sync` brought down has its global row's id.
  if (globalId === id && globalStore === undefined) {
    const inPlace = `Promoted ${id} in place: `;
    const line =
      originProject === null
        ? `${inPlace}nothing was copied. This row has no project, ` +
          "so a member's project-scoped context read leaves it out."
        : originProject === ''
          ? `${inPlace}nothing was copied. This row is user-global, so every project's context read includes it.`
          : `${inPlace}this shared store already serves it to its project, so nothing was copied.`;
    console.log(line);
    return;
  }
  console.log(`Promoted ${id} to global store as ${globalId}`);
  if (globalStore !== undefined) console.log(`   Global store: ${globalStore}`);
}

async function promoteOn(server: ServerTarget, id: string, to?: string): Promise<Promoted> {
  const infra = cliInfra();
  const project = callerProjectOf(infra.machine.projectIdentity(workingFolder({ infra })));
  try {
    return await reached(server.url, true, () =>
      postPromote(server.url, server.apiKey, id, project, to),
    );
  } catch (err) {
    fail(`Failed to promote: ${errorMessage(err)}`);
  }
}

export async function handleShare({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const shareId = oneIdArg(args);
  if (shareId === '--auto' || boolFlag(flags, 'auto')) {
    await shareAuto(hippoRoot, tenantId, flags);
  } else if (shareId) {
    requireInit(hippoRoot);
    const force = boolFlag(flags, 'force');
    const ctx = cliApiContext(hippoRoot, tenantId);
    const result = await api.shareToGlobal(ctx, parseMemoryIdInput(shareId), { force });
    if (result.kind === 'shared') {
      console.log(`Shared [${result.entry.id}] to global store.`);
      console.log(`  Source: ${result.entry.source}`);
      console.log(
        '  If you forget, supersede or invalidate this memory, the copy goes too. To keep a copy, use hippo promote.',
      );
    } else if (result.kind === 'already-shared') {
      console.log(`Already shared: the global store holds this text as [${result.existingId}].`);
    } else {
      const entry = await memoryGet(ctx, shareId);
      if (entry) {
        const score = api.transferScore(entry);
        console.log(`Transfer score too low (${fmt(score)}). This memory looks project-specific.`);
        console.log('Use --force to share anyway.');
      } else {
        fail(`Memory not found: ${shareId}`);
      }
    }
  } else {
    fail('Usage: hippo share <memory_id> [--force] or hippo share --auto [--dry-run]');
  }
}

/** `hippo share --auto`: shares every memory at or above the transfer threshold. */
async function shareAuto(hippoRoot: string, tenantId: string, flags: CliFlags): Promise<void> {
  requireInit(hippoRoot);
  const minScore = numberFlag(flags, 'min-score') ?? api.AUTO_SHARE_MIN_SCORE;
  const dryRun = boolFlag(flags, 'dry-run');
  const results = await api.autoShareToGlobal(cliApiContext(hippoRoot, tenantId), {
    minScore,
    dryRun,
  });
  if (results.length === 0) {
    console.log('No memories meet the sharing threshold.');
  } else if (dryRun) {
    console.log(`Would share ${results.length} memories:\n`);
    for (const e of results) {
      const score = api.transferScore(e);
      const head = framedText(e.tags, truncateCodePointSafe(e.content, CONTENT_PREVIEW_CHARS));
      console.log(`  ${e.id} (transfer=${fmt(score)}) ${head}...`);
    }
  } else {
    console.log(`Shared ${results.length} memories to global store.`);
    for (const e of results) {
      console.log(`  ${e.id} <- ${e.source}`);
    }
  }
}

export async function handlePeers({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  // Tenant-scoped by default; --all-tenants gives the host-wide view for cross-tenant peer
  // discovery.
  const allTenants = boolFlag(flags, 'all-tenants');
  const peers = await api.sharePeers(cliApiContext(hippoRoot, tenantId), { allTenants });
  if (peers.length === 0) {
    console.log('No peers found. Share memories with: hippo share <id>');
  } else {
    const scopeLabel = allTenants
      ? 'global store (all tenants)'
      : `global store (tenant "${tenantId}")`;
    console.log(`${plural(peers.length, 'project')} contributing to ${scopeLabel}:\n`);
    for (const p of peers) {
      console.log(
        `  ${p.project.padEnd(25)} ${String(p.count).padStart(4)} memories  ` +
          `(latest: ${localDay(p.latest)})`,
      );
    }
  }
}

/** The rows an export writes: all of the store it names, or with --project those of one project. */
async function rowsToExport(
  root: string,
  tenantId: string,
  flags: CliFlags,
): Promise<MemoryEntry[]> {
  const name = flagValueless(flags, 'project') ? '' : stringFlagOrExit(flags, 'project');
  if (name === '') fail('export: --project needs a project name.');
  const origins = name === undefined ? undefined : [name];
  const entries = await memoryList(cliApiContext(root, tenantId), {}, { origins });
  if (name !== undefined && entries.length === 0) {
    const [where, flag] = boolFlag(flags, 'global')
      ? ['the global store', ' --global']
      : ['this store', ''];
    fail(
      `export: no memory of a project named "${name}" in ${where}. ` +
        `\`hippo projects list${flag}\` prints the names; one in brackets is no project.`,
    );
  }
  return entries;
}

export async function handleExport({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const root = boolFlag(flags, 'global') ? cliGlobalRoot() : hippoRoot;
  requireInit(root);
  const outputPath = args[0] || null;
  const named = /\.(md|markdown)$/i.test(outputPath ?? '') ? 'markdown' : 'json';
  const format = (stringFlagOrExit(flags, 'format') || named).toLowerCase();
  if (!['json', 'markdown', 'md'].includes(format)) {
    fail(`export: --format must be 'json' or 'markdown', not '${format}'.`);
  }
  const entries = await rowsToExport(root, tenantId, flags);

  let output: string;
  if (format === 'markdown' || format === 'md') {
    output = entries
      .map((e) => {
        const meta = [
          `id: ${e.id}`,
          `created: ${e.created}`,
          `tags: ${framedText(e.tags, e.tags.join(', '))}`,
          `confidence: ${e.confidence}`,
          `half_life: ${e.halfLifeDays}d`,
          `strength: ${e.strength.toFixed(2)}`,
        ].join(' | ');
        return `### ${e.id}\n\n${framedText(e.tags, shownText(e))}\n\n_${meta}_`;
      })
      .join('\n\n---\n\n');
  } else {
    output = JSON.stringify(entries.map(toWire), null, 2);
  }

  if (outputPath) {
    fs.writeFileSync(outputPath, output, 'utf8');
    console.log(`Exported ${entries.length} memories to ${outputPath}`);
  } else {
    console.log(output);
  }
}
