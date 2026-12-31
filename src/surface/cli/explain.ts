// The `hippo explain` verb; main() loads it lazily from the command table.

import { confidenceFacets } from '../../base/memory/strength.js';
import { leadInField } from '../../base/memory/lead-in.js';
import { type ScoreBreakdown, type SearchResult } from '../../base/rank/search-types.js';
import * as api from '../../api/index.js';
import { NO_SESSION, otherProjectsLine, scopeHiddenCount } from '../../api/recall/rows.js';
import { cliApiContext, cliSecondStore, cliStore, type CliStore } from './api-context.js';
import type { RankRecallResult } from '../../api/recall/pipeline.js';
import { framedText, untrustedField } from '../../domain/trust/instruction-detect.js';
import { printError } from './output.js';
import { boolFlag, type CliFlags, type CommandContext, DASH_TEXT_HINT } from './flag-values.js';
import type { RetiredShown } from './retired.js';
import { undeclaredFlags } from './flags.js';
import { requireInit } from './shared.js';
import { MEMORY_VERBS } from './verbs/memory.js';
import { isInitialized } from '../../host/project-identity.js';
import { fmt } from './print.js';
import { fail } from './exit.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';
import { plural } from '../../base/util/format.js';

const EXPLAIN_PREVIEW_CHARS = 48;

/** The SQL predicate drops denied rows before the window, so an unscoped probe counts what the
 * policy hides. */
async function noteScopeHidden(
  ctx: ReturnType<typeof cliApiContext>,
  global: CliStore | undefined,
  query: string,
  requested: string | undefined,
): Promise<void> {
  const hidden = await scopeHiddenCount(ctx, query, global, requested);
  if (hidden > 0) {
    printError(
      `[note] ${plural(hidden, 'candidate')} hidden by recall scope policy (pass an explicit --scope to inspect).`,
    );
  }
}

/** Where the read-only ranking lands; a `let` the callback assigned would read as never-assigned
 * after the await. */
interface InspectedSlot {
  rank?: RankRecallResult;
  results?: SearchResult[];
}

interface ExplainQueryOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly query: string;
  readonly flags: CliFlags;
}

/** Ranks and fits as `hippo recall` does, so it lists the rows recall prints, and records nothing. */
async function explainQuery(options: ExplainQueryOptions): Promise<void> {
  const { hippoRoot, tenantId, query, flags } = options;
  requireInit(hippoRoot);
  // Loaded here, not at the top, since the modules this verb starts with have a ceiling.
  const { explainRetirements } = await import('./retired.js');
  const { parseRecallFlags } = await import('./recall-flags.js');
  const { fitRecallBlock, priceRecallEntries, rankOptions } = await import('./recall-block.js');
  const ctx = cliApiContext(hippoRoot, tenantId);
  const parsed = parseRecallFlags(ctx, flags);
  const priced = priceRecallEntries(ctx, query, parsed);
  const { globalRoot } = parsed.setting;
  const beside = globalRoot !== hippoRoot && priced.globalOn;
  const probed = beside ? cliStore(globalRoot) : undefined;
  await noteScopeHidden(ctx, probed, query, parsed.explicitScope || undefined);

  const slot: InspectedSlot = {};
  await api.retrieveWithCliCore(
    ctx,
    { query, boost: { goalTag: parsed.goalTag, sessionId: parsed.sessionId } },
    {
      rank: { ...rankOptions(query, flags, parsed, priced), why: true, explain: true },
      sources: beside ? cliSecondStore(globalRoot) : undefined,
      inspect: (rank, planning) => {
        slot.rank = rank;
        const ranked = { rank, ...priced };
        slot.results = fitRecallBlock({
          ctx,
          query,
          parsed,
          ranked,
          planning,
          loaded: NO_SESSION,
        }).results;
      },
    },
  );
  const { rank, results } = slot;
  if (!rank || !results) throw new Error('explain ranked but inspected nothing');
  const sides = { isGlobal: priced.isGlobal, globalRoot };
  const crossProject = boolFlag(flags, 'cross-project');
  printExplainResults({
    retired: await explainRetirements(ctx, results, { ...sides, crossProject }),
    rank,
    results,
    usePhysics: parsed.engine.usePhysics,
    query,
    asJson: parsed.asJson,
    now: ctx.infra.clock(),
  });
}

type RetiredById = ReadonlyMap<string, RetiredShown>;

interface PrintExplainResultsOptions {
  readonly retired: RetiredById;
  readonly rank: RankRecallResult;
  readonly results: SearchResult[];
  readonly usePhysics: boolean;
  readonly query: string;
  readonly asJson: boolean;
  readonly now: Date;
}

function printExplainResults({
  retired,
  rank,
  results,
  usePhysics,
  query,
  asJson,
  now,
}: PrintExplainResultsOptions): void {
  const hasGlobal = rank.globalEntries.length > 0;
  const modeUsed: 'physics' | 'searchBothHybrid' | 'hybrid' =
    usePhysics && !hasGlobal ? 'physics' : hasGlobal ? 'searchBothHybrid' : 'hybrid';

  const candidates = rank.localEntries.length + rank.globalEntries.length;

  if (asJson) {
    printExplainJson({ retired, results, query, modeUsed, candidates, now });
    return;
  }

  const others = rank.otherProjects;
  if (others > 0) printError(`[note] ${otherProjectsLine(others, '--cross-project')}`);
  if (results.length === 0) {
    console.log(`No memories matched "${query}" (scanned ${candidates}).`);
    return;
  }

  printExplainTable(results, query, modeUsed, candidates);
  results.forEach((r, i) => printExplainBreakdown(r, i, retired.get(r.entry.id)));

  console.log('Note: explain does not mark memories as retrieved (read-only).');
}

interface PrintExplainJsonOptions {
  readonly retired: RetiredById;
  readonly results: SearchResult[];
  readonly query: string;
  readonly modeUsed: string;
  readonly candidates: number;
  readonly now: Date;
}

function printExplainJson({
  retired,
  results,
  query,
  modeUsed,
  candidates,
  now,
}: PrintExplainJsonOptions): void {
  const output = results.map((r, rank) => ({
    rank: rank + 1,
    id: r.entry.id,
    layer: r.entry.layer,
    confidence: confidenceFacets(r.entry, now).tier,
    aged_out: confidenceFacets(r.entry, now).agedOut,
    score: r.score,
    tokens: r.tokens,
    tags: r.entry.tags,
    content: r.entry.content,
    ...untrustedField(r.entry.tags),
    ...leadInField(r.entry),
    retired: retired.get(r.entry.id)?.json,
    breakdown: r.breakdown,
    ...(r.rerankTrace && { rerankTrace: r.rerankTrace }),
  }));
  console.log(
    JSON.stringify({
      query,
      mode: modeUsed,
      candidates,
      returned: output.length,
      results: output,
    }),
  );
}

function printExplainTable(
  results: SearchResult[],
  query: string,
  modeUsed: string,
  candidates: number,
): void {
  console.log(`Query: "${query}"`);
  console.log(`Mode:  ${modeUsed}   candidates: ${candidates}   returned: ${results.length}`);
  console.log();
  console.log('Rank  Score   Strength  Age    Layer      ID                Preview');
  console.log(
    '----- ------- --------- ------ ---------- ----------------- ---------------------------------',
  );
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const b = r.breakdown;
    // A preview shows the memory itself: a lead-in first would fill the cut.
    const preview = truncateCodePointSafe(
      r.entry.content.replace(/\s+/g, ' '),
      EXPLAIN_PREVIEW_CHARS,
    );
    const ageStr = b ? `${b.ageDays}d` : '?';
    console.log(
      `${String(i + 1).padEnd(5)} ${fmt(r.score, 3).padEnd(7)} ${fmt(r.entry.strength).padEnd(9)} ` +
        `${ageStr.padEnd(6)} ${r.entry.layer.padEnd(10)} ${r.entry.id.padEnd(17)} ${framedText(r.entry.tags, preview)}`,
    );
  }
  console.log();
}

function printExplainBreakdown(r: SearchResult, i: number, retired?: RetiredShown): void {
  const b = r.breakdown;
  console.log(`[${i + 1}] ${r.entry.id}   composite=${fmt(r.score, 4)}`);
  for (const line of retired?.lines ?? []) console.log(line);
  if (!b) {
    console.log('    (no breakdown available)');
    console.log();
    return;
  }
  if (b.mode === 'physics') {
    console.log(`    mode:      physics-gravity`);
    console.log(`    cosine:    ${fmt(b.cosine, 3)}  (pre-amp baseline)`);
    console.log(`    final:     ${fmt(b.final, 4)}  (post-amp, from physics scorer)`);
  } else {
    printHybridBreakdown(r, b);
  }
  // A later step, such as the boost of a session goal, moves the composite away from `final`.
  for (const { stage, scoreBefore, scoreAfter, note } of r.rerankTrace ?? []) {
    const why = note ? `  (${note})` : '';
    console.log(`    ${stage}: ${fmt(scoreBefore, 4)} -> ${fmt(scoreAfter, 4)}${why}`);
  }
  console.log();
}

function printHybridBreakdown(r: SearchResult, b: ScoreBreakdown): void {
  const matched = b.matchedTerms.length > 0 ? b.matchedTerms.join(', ') : '(none)';
  console.log(
    `    mode:      ${b.mode}${b.mode === 'hybrid-no-vec' ? '  (no cached doc vector — run `hippo embed`)' : ''}`,
  );
  console.log(
    `    BM25:      raw=${fmt(r.bm25, 3)}  normalized=${fmt(b.normBm25, 3)}  weight=${fmt(b.bm25Weight, 2)}  matched=[${matched}]`,
  );
  console.log(`    embedding: cosine=${fmt(b.cosine, 3)}  weight=${fmt(b.embeddingWeight, 2)}`);
  console.log(
    `    base:      ${fmt(b.bm25Weight, 2)}*${fmt(b.normBm25, 3)} + ${fmt(b.embeddingWeight, 2)}*${fmt(b.cosine, 3)} = ${fmt(b.base, 4)}`,
  );
  console.log(
    `    strength:  x${fmt(b.strengthMultiplier, 3)}  (strength=${fmt(r.entry.strength, 3)})`,
  );
  console.log(`    recency:   x${fmt(b.recencyMultiplier, 3)}  (age=${b.ageDays}d)`);
  printBoostLines(r, b);
  console.log(`    final:     ${fmt(b.final, 4)}`);
}

/** The multipliers that differ from 1, then the MMR move when diversity re-ranked the row. */
function printBoostLines(r: SearchResult, b: ScoreBreakdown): void {
  if (b.decisionBoost !== 1) {
    console.log(`    decision:  x${fmt(b.decisionBoost, 2)}  (tagged 'decision')`);
  }
  if (b.scopeBoost !== 1) {
    console.log(
      `    scope:     x${fmt(b.scopeBoost, 2)}  (scope tag ${b.scopeBoost > 1 ? 'match' : 'mismatch'})`,
    );
  }
  if (b.pathBoost !== 1) {
    console.log(`    path:      x${fmt(b.pathBoost, 3)}  (cwd path tag overlap)`);
  }
  if (b.sourceBump !== 1) {
    console.log(`    source:    x${fmt(b.sourceBump, 2)}  (local priority bump over global)`);
  }
  if (b.outcomeBoost !== 1) {
    console.log(
      `    outcome:   x${fmt(b.outcomeBoost, 3)}  ` +
        `(user feedback: pos-neg = ${(r.entry.outcomePositive ?? 0) - (r.entry.outcomeNegative ?? 0)})`,
    );
  }
  if (b.churnStaleMultiplier !== 1) {
    console.log(`    churn:     x${fmt(b.churnStaleMultiplier, 2)}  (tagged 'churn-stale')`);
  }
  if (b.preMmrRank !== undefined && b.postMmrRank !== undefined && b.preMmrRank !== b.postMmrRank) {
    const arrow = b.postMmrRank < b.preMmrRank ? 'up' : 'down';
    console.log(`    mmr:       rank ${b.preMmrRank} -> ${b.postMmrRank}  (diversity ${arrow})`);
  }
}

/** The flags that explain declares: hippo calls any other one ignored, so recall's reader must not see it. */
function ownFlags(flags: CliFlags): CliFlags {
  const ignored = undeclaredFlags(MEMORY_VERBS.explain.flags, Object.keys(flags));
  return Object.fromEntries(Object.entries(flags).filter(([name]) => !ignored.includes(name)));
}

export async function handleExplain({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const query = args.join(' ').trim();
  if (!query) {
    fail(`Please provide a search query. ${DASH_TEXT_HINT}`);
  }
  // The hook code loads only for a folder with no store, where recall answers from the global one.
  const root = isInitialized(hippoRoot)
    ? hippoRoot
    : (await import('./hook-runtime.js')).hookStoreRoot(hippoRoot);
  await explainQuery({ hippoRoot: root, tenantId, query, flags: ownFlags(flags) });
}
