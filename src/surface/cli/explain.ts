// The `hippo explain` verb; main() loads it lazily from the command table.

import { envActiveScope } from '../../base/util/env.js';
import { confidenceFacets } from '../../base/memory/strength.js';
import { leadInField } from '../../base/memory/lead-in.js';
import {
  DEFAULT_RECALL_BUDGET,
  type ScoreBreakdown,
  type SearchResult,
} from '../../base/rank/search-types.js';
import { dropHeldCopies } from '../../base/util/same-text.js';
import * as api from '../../api/index.js';
import {
  otherProjectsLine,
  recallRowOrigin,
  recallStoreSetting,
  scopeHiddenCount,
} from '../../api/recall/rows.js';
import { cliApiContext, cliSecondStore, cliStore, type CliStore } from './api-context.js';
import type { RankRecallResult } from '../../api/recall/pipeline.js';
import { printedTokens } from '../../api/context/context-render.js';
import { framedText, untrustedField } from '../../domain/trust/instruction-detect.js';
import { printError } from './output.js';
import {
  parseLimitFlag,
  parseBudgetFlag,
  type CliFlags,
  type CommandContext,
  parseAsOfFlag,
  engineFlags,
  boolFlag,
  stringFlagOrExit,
  DASH_TEXT_HINT,
} from './flag-values.js';
import { requireInit, workingFolder } from './shared.js';
import { isInitialized } from '../../host/project-identity.js';
import { fmt, recallEntryText, recallHeading } from './print.js';
import { fail } from './exit.js';
import { plural } from '../../base/util/format.js';
import { cliGlobalRoot } from './cli-global.js';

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
}

interface ExplainQueryOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly query: string;
  readonly flags: CliFlags;
}

async function explainQuery({
  hippoRoot,
  tenantId,
  query,
  flags,
}: ExplainQueryOptions): Promise<void> {
  requireInit(hippoRoot);

  const budget = parseBudgetFlag(flags, DEFAULT_RECALL_BUDGET);
  const limit = parseLimitFlag(flags, 'limit');
  const asJson = boolFlag(flags, 'json');
  const includeSuperseded = boolFlag(flags, 'include-superseded');
  const asOf = parseAsOfFlag(flags);
  const globalRoot = cliGlobalRoot();
  const ctx = cliApiContext(hippoRoot, tenantId);
  const scope = await explainScope(ctx, flags, globalRoot, query);

  const caller = ctx.infra.machine.projectIdentity(workingFolder(ctx));
  const project = api.recallProjectFor(ctx, caller, boolFlag(flags, 'cross-project'));

  const engine = engineFlags(flags, ctx.config);
  // Priced as recall prints each result, so explain returns what recall's engines would.
  const now = ctx.infra.clock();
  const cost = (r: SearchResult): number =>
    printedTokens(
      recallEntryText({ r, query, showWhy: false, isGlobal: scope.origin.isGlobal(r), now }),
    );
  const entryBudget = Math.max(0, budget - printedTokens(recallHeading(budget, budget, query)));

  const rank = await inspectRanking(ctx, query, {
    rank: {
      budget: entryBudget,
      cost,
      limit,
      includeSuperseded,
      asOf,
      explicitScope: scope.explicitScope,
      project,
      countOthers: true,
      activeScope: scope.activeScope,
      ...engine,
      multihop: ctx.config.multihop.enabled,
      explain: true,
    },
    sources: scope.origin.globalOn ? cliSecondStore(globalRoot) : undefined,
  });
  printExplainResults({ rank, usePhysics: engine.usePhysics, query, asJson, now });
}

interface ExplainScope {
  readonly explicitScope: string | null;
  readonly activeScope: string | null;
  readonly origin: ReturnType<typeof recallRowOrigin>;
}

async function explainScope(
  ctx: ReturnType<typeof cliApiContext>,
  flags: CliFlags,
  globalRoot: string,
  query: string,
): Promise<ExplainScope> {
  // Explain shows what recall would see, so it applies the same scope rule.
  const explicitScope = stringFlagOrExit(flags, 'scope') ?? null;
  const activeScope = explicitScope || envActiveScope();
  // Unlike recall, explain reads the global store whenever it exists, even when it is the local
  // root.
  const origin = recallRowOrigin(ctx, recallStoreSetting(ctx, activeScope));
  await noteScopeHidden(
    ctx,
    origin.globalOn ? cliStore(globalRoot) : undefined,
    query,
    explicitScope || undefined,
  );
  return { explicitScope, activeScope, origin };
}

async function inspectRanking(
  ctx: ReturnType<typeof cliApiContext>,
  query: string,
  ranking: Omit<api.CliCoreInspection, 'inspect'>,
): Promise<RankRecallResult> {
  const slot: InspectedSlot = {};
  await api.retrieveWithCliCore(
    ctx,
    { query },
    {
      rank: ranking.rank,
      sources: ranking.sources,
      inspect: (inspected) => {
        slot.rank = inspected;
      },
    },
  );
  const rank = slot.rank;
  if (!rank) throw new Error('explain ranked but inspected nothing');
  return rank;
}

interface PrintExplainResultsOptions {
  readonly rank: RankRecallResult;
  readonly usePhysics: boolean;
  readonly query: string;
  readonly asJson: boolean;
  readonly now: Date;
}

function printExplainResults({
  rank,
  usePhysics,
  query,
  asJson,
  now,
}: PrintExplainResultsOptions): void {
  const hasGlobal = rank.globalEntries.length > 0;
  const modeUsed: 'physics' | 'searchBothHybrid' | 'hybrid' =
    usePhysics && !hasGlobal ? 'physics' : hasGlobal ? 'searchBothHybrid' : 'hybrid';
  const results = dropHeldCopies(rank.results, (r) => r.entry);

  const candidates = rank.localEntries.length + rank.globalEntries.length;

  if (asJson) {
    printExplainJson({ results, query, modeUsed, candidates, now });
    return;
  }

  const others = rank.otherProjects;
  if (others > 0) printError(`[note] ${otherProjectsLine(others, '--cross-project')}`);
  if (results.length === 0) {
    console.log(`No memories matched "${query}" (scanned ${candidates}).`);
    return;
  }

  printExplainTable(results, query, modeUsed, candidates);
  results.forEach((r, i) => printExplainBreakdown(r, i));

  console.log('Note: explain does not mark memories as retrieved (read-only).');
}

interface PrintExplainJsonOptions {
  readonly results: SearchResult[];
  readonly query: string;
  readonly modeUsed: string;
  readonly candidates: number;
  readonly now: Date;
}

function printExplainJson({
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
    breakdown: r.breakdown,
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
    const preview = r.entry.content.replace(/\s+/g, ' ').slice(0, EXPLAIN_PREVIEW_CHARS);
    const ageStr = b ? `${b.ageDays}d` : '?';
    console.log(
      `${String(i + 1).padEnd(5)} ${fmt(r.score, 3).padEnd(7)} ${fmt(r.entry.strength).padEnd(9)} ` +
        `${ageStr.padEnd(6)} ${r.entry.layer.padEnd(10)} ${r.entry.id.padEnd(17)} ${framedText(r.entry.tags, preview)}`,
    );
  }
  console.log();
}

function printExplainBreakdown(r: SearchResult, i: number): void {
  const b = r.breakdown;
  console.log(`[${i + 1}] ${r.entry.id}   composite=${fmt(r.score, 4)}`);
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
  await explainQuery({ hippoRoot: root, tenantId, query, flags });
}
