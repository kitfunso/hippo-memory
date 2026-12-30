// Store upkeep verbs: `hippo refine`, `hippo dedup` and `hippo embed`.

import { inFrame } from '../../domain/trust/instruction-detect.js';
import { llmRoute } from '../../infra/llm-route.js';
import { llmFromEnv } from '../../infra/ports.js';
import { dedupWholeStore, type DedupResult } from '../../api/sleep/dedup.js';
import { groupDedupPairs } from '../../base/memory/dedup-pairs.js';
import type { EmbeddingProvider } from '../../base/ports/embedder.js';
import {
  embedCoverage,
  memoryEmbedMissing,
  resetPhysicsFromVectors,
  storedVectorCount,
} from '../../api/embeddings.js';
import { memoryCountAll } from '../../api/memories/memories.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { refineStore } from './refine-llm.js';
import { printError } from './output.js';
import {
  boolFlag,
  numberFlag,
  stringFlagOrExit,
  type CommandContext,
  hasFlag,
} from './flag-values.js';
import { refuseWords, requireInit, resolveAuthRoot } from './shared.js';
import { errorMessage } from '../../base/util/log.js';
import { fail } from './exit.js';
import { embedderInstallAdvice } from './embedder-install.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';

const MAX_FAILED_SHOWN = 5;
const MAX_PAIRS_SHOWN = 15;
const PAIR_PREVIEW_CHARS = 90;

export async function handleRefine({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  requireInit(hippoRoot);

  const route = llmRoute();
  if (route.kind === 'refused') fail(`hippo refine: ${route.reason}`);
  const llm = llmFromEnv();
  if (!llm) {
    fail(
      'hippo refine needs a model: set HIPPO_LLM_BASE_URL and HIPPO_LLM_MODEL, or ANTHROPIC_API_KEY.',
    );
  }

  const dryRun = boolFlag(flags, 'dry-run');
  const all = boolFlag(flags, 'all');
  const limit = numberFlag(flags, 'limit');
  const model = stringFlagOrExit(flags, 'model') || undefined;
  const asJson = boolFlag(flags, 'json');

  const result = await refineStore(hippoRoot, {
    llm,
    model,
    limit,
    dryRun,
    all,
    tenantId,
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Scanned:  ${result.scanned} consolidated semantic memories`);
  console.log(`Refined:  ${result.refined}${dryRun ? '  (dry-run — no writes)' : ''}`);
  console.log(`Skipped:  ${result.skipped}`);
  console.log(`Failed:   ${result.failed}`);
  if (result.failed > 0) {
    console.log('\nFailures:');
    for (const d of result.details
      .filter((x) => x.status === 'failed')
      .slice(0, MAX_FAILED_SHOWN)) {
      console.log(`  ${d.id}: ${d.reason}`);
    }
  }
}

export async function handleDedup({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  refuseWords('dedup', args);
  requireInit(hippoRoot);

  const dryRun = boolFlag(flags, 'dry-run');
  if (hasFlag(flags, 'threshold')) {
    printError(
      'hippo dedup: --threshold is ignored; a duplicate is the same text apart from spacing and accent spelling.',
    );
  }

  const total = await memoryCountAll(cliApiContext(hippoRoot, tenantId));
  console.log(
    `Scanning ${total} memories for duplicates (same text apart from spacing and accent spelling)${dryRun ? ' (dry run)' : ''}...\n`,
  );

  const result = await dedupWholeStore(cliApiContext(hippoRoot, tenantId), { dryRun });

  if (result.removed === 0) {
    console.log('No duplicates found.');
    return;
  }

  printDedupGroups(result, dryRun);
  printDedupPairs(result, dryRun);
}

function printDedupGroups(result: DedupResult, dryRun: boolean): void {
  // Group by reason
  const {
    semantic: sameLayerSem,
    episodic: sameLayerEpi,
    cross: crossLayer,
  } = groupDedupPairs(result.pairs);

  console.log(`${dryRun ? 'Would remove' : 'Removed'} ${result.removed} duplicates:`);
  if (sameLayerSem.length > 0) {
    console.log(
      `  ${sameLayerSem.length} redundant semantic memories (consolidation regenerated near-identical patterns)`,
    );
  }
  if (sameLayerEpi.length > 0) {
    console.log(
      `  ${sameLayerEpi.length} duplicate episodic memories (same lesson learned from multiple sources)`,
    );
  }
  if (crossLayer.length > 0) {
    console.log(
      `  ${crossLayer.length} cross-layer duplicates (episodic content already consolidated into semantic)`,
    );
  }
}

function printDedupPairs(result: DedupResult, dryRun: boolean): void {
  console.log('');
  const shown = dryRun ? result.pairs : result.pairs.slice(0, MAX_PAIRS_SHOWN);
  for (const pair of shown) {
    const simPct = (pair.similarity * 100).toFixed(0);
    const action = dryRun ? 'Would remove' : 'Removed';
    console.log(
      `  ${simPct}% similar | kept [${pair.keptLayer}] strength=${pair.keptStrength.toFixed(2)}`,
    );
    console.log(
      `    ${inFrame(pair.keptUntrusted, truncateCodePointSafe(pair.keptContent, PAIR_PREVIEW_CHARS))}`,
    );
    console.log(`  ${action} [${pair.removedLayer}] strength=${pair.removedStrength.toFixed(2)}`);
    console.log(
      `    ${inFrame(pair.removedUntrusted, truncateCodePointSafe(pair.removedContent, PAIR_PREVIEW_CHARS))}`,
    );
    console.log('');
  }
  if (result.pairs.length > shown.length) {
    console.log(
      `  ... and ${result.pairs.length - shown.length} more (--dry-run lists all, before the real run)`,
    );
  }
}

export async function handleEmbed(
  { hippoRoot, tenantId, flags }: CommandContext,
  given?: EmbeddingProvider,
): Promise<void> {
  // --global mirrors resolveAuthRoot: initGlobal() + the global root, skipping the local
  // requireInit, so it heals pre-1.27.0 global stores from a directory with no local .hippo.
  const root = resolveAuthRoot(hippoRoot, flags);
  const ctx = cliApiContext(root, tenantId);

  // --status and --reset-physics only read cached state, so they must work with no provider key
  // (e.g. removed after an earlier embed); the provider-availability gate is deferred to the embed
  // path.
  if (boolFlag(flags, 'reset-physics')) {
    await resetPhysics(ctx);
    return;
  }

  if (boolFlag(flags, 'status')) {
    await printEmbedStatus(ctx);
    return;
  }

  const provider = readyEmbedProvider(ctx, given);
  if (!provider) return;
  await embedMissing(ctx, provider);
}

/** Embeds what has no vector yet; a failure or a leftover sets exit code 1, the saved part kept. */
async function embedMissing(ctx: CliContext, provider: EmbeddingProvider): Promise<void> {
  console.log('Embedding all memories (this may take a moment on first run to download model)...');
  let count: number;
  try {
    count = await memoryEmbedMissing(ctx, provider);
    // With no row to embed nothing loads the model, and doctor sends a user here to fetch it.
    if (count === 0 && provider.weightsOnDisk?.() === false) await provider.embed(['hippo']);
  } catch (err) {
    printError(`Embedding failed: ${errorMessage(err)}`);
    printError(
      `Partial progress saved: ${await storedVectorCount(ctx)} embeddings on disk. Re-run \`hippo embed\` to resume.`,
    );
    process.exitCode = 1;
    return;
  }
  const after = await embedCoverage(ctx);
  console.log(`Done. ${count} new embeddings created. ${after.vectors}/${after.memories} total.`);
  const unembedded = after.memories - after.embedded;
  if (unembedded > 0) {
    printError(
      `${unembedded} memories are still not embedded (the warnings above name them). Re-run \`hippo embed\` to retry.`,
    );
    process.exitCode = 1;
  }
}

async function resetPhysics(ctx: CliContext): Promise<void> {
  const count = await resetPhysicsFromVectors(ctx);
  console.log(`Reset physics state: ${count} particles re-initialized from embeddings.`);
}

async function printEmbedStatus(ctx: CliContext): Promise<void> {
  const { memories, vectors, embedded } = await embedCoverage(ctx);
  console.log(`Embedding status: ${embedded}/${memories} memories embedded`);
  const orphaned = vectors - embedded;
  if (orphaned > 0) {
    console.log(`  ${orphaned} orphaned embeddings (run \`hippo embed\` to prune)`);
  }
  const missing = memories - embedded;
  if (missing > 0) {
    console.log(`  ${missing} memories need embedding (run \`hippo embed\` to embed them)`);
  }
}

/** The provider to embed with, or null after saying why none is usable. */
function readyEmbedProvider(ctx: CliContext, given?: EmbeddingProvider): EmbeddingProvider | null {
  // Embedding (unlike status/reset) needs an available provider.
  const embedProvider =
    given ??
    (() => {
      try {
        return ctx.infra.embedderFor(ctx.config.embeddings);
      } catch (err) {
        printError(errorMessage(err));
        return null;
      }
    })();
  if (!embedProvider) {
    process.exitCode = 1;
    return null;
  }
  if (embedProvider.isAvailable()) return embedProvider;
  if (ctx.config.embeddings.enabled === false) {
    console.log(
      'Embeddings are disabled in config (embeddings.enabled = false). Set it to true or "auto" to enable.',
    );
    return null;
  }
  if (embedProvider.kind === 'local') {
    console.log(`Embeddings not available. To turn them on, ${embedderInstallAdvice()}`);
    process.exitCode = 1;
  } else {
    printError(
      `Embedding provider '${embedProvider.kind}' is configured but ${embedProvider.keyEnv} is not set.`,
    );
    printError(
      `Export ${embedProvider.keyEnv}, or set config.embeddings.provider back to 'local'.`,
    );
    process.exitCode = 1;
  }
  return null;
}
