// Read-only report verbs: status, inspect, tokens, failures, provenance, correction latency, doctor
// and support bundle.

import { framedText } from '../../domain/trust/instruction-detect.js';
import { envHomeDir } from '../../base/util/env.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import {
  calculateStrength,
  calculateRewardFactor,
  resolveConfidence,
  type StrengthModel,
} from '../../base/memory/strength.js';
import { strengthOf } from '../../api/types.js';
import { Layer, type MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import type { EmbeddingProvider } from '../../base/ports/embedder.js';
import { computeSystemEnergy } from '../../base/rank/physics.js';
import { runDoctor, formatDoctor } from './doctor.js';
import { buildSupportBundle, TAIL_MAX_LINES } from './support-bundle.js';
import { PACKAGE_VERSION } from '../../base/util/version.js';
import { FAILURE_LOG_RETENTION_DAYS } from '../../base/records/failure-log-retention.js';
import * as api from '../../api/index.js';
import { DEFAULT_REPORT_WINDOW_DAYS } from '../../api/tokens.js';
import { memoryGet } from '../../api/memories/memories.js';
import {
  correctionLatencyReport,
  embeddingReindexNeeded,
  provenanceCoverageReport,
  storeStatus,
  storedParticleStats,
  vectorSummary,
} from '../../api/status.js';
import type { StatusCounts } from '../../base/ports/store/reports.js';
import type { ParticleStats, StoredVectorSummary } from '../../base/ports/store.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { defaultDiagnostics } from '../open-store.js';
import { cliGlobalRoot } from './cli-global.js';

import { errorCode, errorMessage, log, errorFields } from '../../base/util/log.js';
import { printError } from './output.js';
import { type CommandContext, boolFlag, positiveIntFlag, stringFlagOrExit } from './flag-values.js';
import { DEFAULT_CONTEXT_BUDGET, pinsLeftOut } from '../../api/context/context.js';
import { contextCost } from '../../api/context/context-render.js';
import { globalMemory, oneIdArg, requireInit, resolveAuthRoot, workingFolder } from './shared.js';
import { fmt } from './print.js';
import { isJsonObject } from '../../base/util/json.js';
import { readPackageVersion } from '../../host/package-version.js';
import { hookStoreRoot } from './hook-runtime.js';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../base/util/time.js';
import { CliExit, fail } from './exit.js';
import { AT_RISK_BELOW } from '../../base/memory/strength-bands.js';

export async function handleStatus(
  { hippoRoot, tenantId }: CommandContext,
  ctx: CliContext = cliApiContext(hippoRoot, tenantId),
): Promise<void> {
  requireInit(hippoRoot);

  const { stats, counts } = await storeStatus(ctx, ctx.infra.clock(), AT_RISK_BELOW);
  const { byLayer, byConfidence, pinned, atRisk, agedOut, avgStrength } = counts;

  console.log('Hippo Status');
  console.log('---------------------------');
  console.log(`Total memories:    ${counts.total}`);
  console.log(`  Buffer:          ${byLayer[Layer.Buffer]}`);
  console.log(`  Episodic:        ${byLayer[Layer.Episodic]}`);
  console.log(`  Semantic:        ${byLayer[Layer.Semantic]}`);
  console.log(`  Trace:           ${byLayer[Layer.Trace]}`);
  console.log(`Pinned:            ${pinned}`);
  await printPinsLeftOut(ctx);
  console.log(`At risk (<${AT_RISK_BELOW}):    ${atRisk}`);
  console.log(`Open conflicts:    ${counts.openConflicts}`);
  console.log(`Avg strength:      ${fmt(avgStrength)}`);
  console.log('');
  console.log('Confidence breakdown:');
  console.log(`  Verified:        ${byConfidence['verified'] ?? 0}`);
  console.log(`  Observed:        ${byConfidence['observed'] ?? 0}`);
  console.log(`  Inferred:        ${byConfidence['inferred'] ?? 0}`);
  console.log(`  Stale:           ${byConfidence['stale'] ?? 0}`);
  console.log(`  Aged out:        ${agedOut}  (of the above; excludes pinned, verified)`);
  console.log('');
  console.log(`Total remembered:  ${stats.total_remembered ?? 0}`);
  console.log(`Total recalled:    ${stats.total_recalled ?? 0}`);
  console.log(`Total forgotten:   ${stats.total_forgotten ?? 0}`);

  const runs = stats.consolidation_runs ?? [];
  if (Array.isArray(runs) && runs.length > 0) {
    const last = runs[runs.length - 1];
    console.log(`Last sleep:        ${isJsonObject(last) ? last['timestamp'] : undefined}`);
  } else {
    console.log(`Last sleep:        never`);
  }

  await printEmbeddingStatus(ctx, counts);
  await printPhysicsStatus(ctx);
}

/** The prompt hook skips a pin over its budget without a word, so status says it. */
async function printPinsLeftOut(ctx: CliContext): Promise<void> {
  if (ctx.config.sharedStore) return;
  const line = await pinsLeftOut(ctx, {
    currentProject: ctx.infra.machine.projectIdentity(workingFolder(ctx)),
    cost: contextCost('additional-context', 'observe', ctx.infra.clock()),
  }).then(
    (count) =>
      count > 0 &&
      `${count} (over the prompt hook's ${DEFAULT_CONTEXT_BUDGET} tokens; unpin what you need least)`,
    (error) => `not counted (${errorMessage(error)})`,
  );
  if (line) console.log(`  Not in prompts:  ${line}`);
}

async function printEmbeddingStatus(
  ctx: CliContext,
  counts: Pick<StatusCounts, 'total' | 'embedded'>,
): Promise<void> {
  const embedProvider = statusEmbedProvider(ctx);
  console.log('');
  if (!embedProvider) {
    console.log(
      `Embeddings:        misconfigured (check embeddings.provider / apiBaseUrl), BM25 only`,
    );
    return;
  }
  const embeddingsDisabled = ctx.config.embeddings.enabled === false;
  const embAvail = embedProvider.isAvailable();
  if (embeddingsDisabled) {
    console.log(`Embeddings:        disabled in config (embeddings.enabled = false), BM25 only`);
  } else if (embedProvider.kind === 'local') {
    console.log(
      `Embeddings:        ${embAvail ? `available [${embedProvider.id}]` : 'not installed (BM25 only)'}`,
    );
  } else if (embAvail) {
    console.log(`Embeddings:        ${embedProvider.kind} api [${embedProvider.id}]`);
  } else {
    console.log(
      `Embeddings:        ${embedProvider.kind} configured but ${embedProvider.keyEnv} not set (BM25 only)`,
    );
  }
  // Show cached counts whenever vectors exist on disk (even when disabled or the key was removed),
  // so the user still sees what is already indexed.
  const summary = await vectorSummary(ctx);
  if (!embAvail && summary.vectors === 0) return;
  console.log(embeddedLine(counts, summary));
  // No index argument: the check then asks hippo.db whether any vector exists instead of loading
  // them.
  if (await embeddingReindexNeeded(ctx, embedProvider.id)) {
    console.log(`                   model changed, run \`hippo embed\` to reindex`);
  }
}

function statusEmbedProvider(ctx: CliContext): EmbeddingProvider | null {
  try {
    return ctx.infra.embedderFor(ctx.config.embeddings);
  } catch (err) {
    // Status reports a bad provider config as "misconfigured" below instead of failing.
    log.warn('status: the embedding provider config is not usable', errorFields(err));
    return null;
  }
}

function embeddedLine(
  counts: Pick<StatusCounts, 'total' | 'embedded'>,
  { vectors, dims }: StoredVectorSummary,
): string {
  const orphaned = vectors - counts.embedded;
  let line = `Embedded:          ${counts.embedded}/${counts.total} memories`;
  if (dims) line += ` (${dims}-dim)`;
  if (orphaned > 0) line += ` (${orphaned} orphaned, run \`hippo embed\` to prune)`;
  return line;
}

// The all-pairs energy sum is quadratic, so a large particle set skips it.
const PHYSICS_ENERGY_STATUS_MAX = 2000;

async function printPhysicsStatus(ctx: CliContext): Promise<void> {
  try {
    const stats = await storedParticleStats(ctx, PHYSICS_ENERGY_STATUS_MAX);
    if (stats.count > 0) {
      console.log('');
      console.log(
        `Physics: ${stats.count} particles, ` +
          `${physicsEnergyText(stats, ctx.config.physics.gMemory)}, avg vel: ${fmt(stats.meanSpeed, 4)}`,
      );
    }
  } catch (err) {
    // The physics table may not exist yet, so status prints without that line.
    log.debug(`physics status skipped: ${errorMessage(err)}`, errorFields(err));
  }
}

export function physicsEnergyText(
  stats: Pick<ParticleStats, 'count' | 'particles'>,
  gMemory: number,
): string {
  if (stats.particles === null) return `energy: skipped (${stats.count} particles)`;
  const energy = computeSystemEnergy(stats.particles, gMemory);
  return `energy: ${fmt(energy.total, 4)} (KE: ${fmt(energy.kinetic, 4)}, PE: ${fmt(energy.potential, 4)})`;
}

interface InspectMemoryOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly id: string;
}

async function inspectMemory({ hippoRoot, tenantId, id }: InspectMemoryOptions): Promise<void> {
  requireInit(hippoRoot);

  const local = cliApiContext(hippoRoot, tenantId);
  const own = await memoryGet(local, id);
  const found = own ? { ctx: local, entry: own } : await globalMemory(tenantId, id);
  // Loaded here, not at the top, since the modules this verb starts with have a ceiling.
  const { printGoneMemory, retiredLines } = await import('./retired.js');
  if (!found) {
    if (await printGoneMemory(local, id)) return;
    fail(`Memory not found: ${id}`);
  }
  const { ctx, entry } = found;
  if (!own) console.log(`Store:  global (${ctx.hippoRoot})`);
  const retired = await retiredLines(ctx, entry);
  printMemoryDetail({ entry, retired }, ctx.infra.clock(), strengthOf(ctx));
}

/** A row and the lines that tell how it was retired. */
interface Inspected {
  readonly entry: MemoryEntry;
  readonly retired: readonly string[];
}

function printMemoryDetail({ entry, retired }: Inspected, now: Date, rules: StrengthModel): void {
  const currentStrength = calculateStrength(entry, now, rules);
  const lastRetrieved = new Date(entry.lastRetrieved);
  const created = new Date(entry.created);
  const ageDays = (now.getTime() - created.getTime()) / DAY_MS;
  const daysSince = (now.getTime() - lastRetrieved.getTime()) / DAY_MS;

  const effectiveConfidence = resolveConfidence(entry, now);

  console.log(`Memory: ${entry.id}`);
  console.log('---------------------------');
  console.log(`Layer:            ${entry.layer}`);
  const effective =
    effectiveConfidence !== entry.confidence ? ` (effective: ${effectiveConfidence})` : '';
  console.log(`Confidence:       ${entry.confidence}${effective}`);
  console.log(`Created:          ${entry.created} (${fmt(ageDays, 1)}d ago)`);
  const lastUse =
    entry.retrievalCount > 0 ? `${entry.lastRetrieved} (${fmt(daysSince, 1)}d ago)` : 'never';
  console.log(`Last retrieved:   ${lastUse}`);
  console.log(`Retrieval count:  ${entry.retrievalCount}`);
  console.log(`Strength (live):  ${fmt(currentStrength)} (stored: ${fmt(entry.strength)})`);
  console.log(`Half-life:        ${entry.halfLifeDays}d`);
  console.log(`Emotional:        ${entry.emotionalValence}`);
  console.log(`Schema fit:       ${entry.schemaFit}`);
  console.log(`Pinned:           ${entry.pinned}`);
  console.log(`Tags:             ${framedText(entry.tags, entry.tags.join(', ') || 'none')}`);
  console.log(`Outcomes:         ${outcomeLabel(entry, rules)}`);
  if (entry.conflictsWith.length > 0) {
    console.log(`Conflicts with:   ${entry.conflictsWith.join(', ')}`);
  }
  // A reader who gets no facts (another project, a private scope) still sees the link, as before.
  if (retired.length > 0) {
    console.log(retired.join('\n'));
  } else if (entry.supersededBy) {
    console.log(`Replaced by:      ${entry.supersededBy} (recall hides this memory)`);
  }
  console.log('');
  console.log('Content:');
  console.log('-'.repeat(40));
  console.log(framedText(entry.tags, shownText(entry)));
}

function outcomeLabel(entry: MemoryEntry, rules: StrengthModel): string {
  const rewardFactor = calculateRewardFactor(entry, rules);
  const pos = entry.outcomePositive ?? 0;
  const neg = entry.outcomeNegative ?? 0;
  return pos === 0 && neg === 0
    ? 'none'
    : `+${pos} / -${neg} (reward factor: ${fmt(rewardFactor)})`;
}

/** `hippo tokens [--days <n>] [--json] [--global]`: the token ledger per surface, tokens saved
 * by skipped unchanged blocks, and re-read hook tokens. Counts are estimates (characters / 4),
 * the same estimate every budget uses. */
export async function handleTokens({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  const root = resolveAuthRoot(hippoRoot, flags);
  const ctx = cliApiContext(root, tenantId);
  const days = positiveIntFlag(flags, 'days');
  const summary = await api.tokenSummary(ctx, { days });
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const windowDays = days ?? DEFAULT_REPORT_WINDOW_DAYS;
  if (summary.surfaces.length === 0) {
    console.log(`No memory text recorded in the last ${windowDays} days.`);
    return;
  }
  printTokenReport(summary, windowDays);
}

function printTokenReport(summary: api.TokenSummary, windowDays: number): void {
  console.log(
    `Memory text handed to agents, last ${windowDays} days (estimated tokens, characters / 4)\n`,
  );
  console.log(
    `  ${'surface'.padEnd(14)}${'sent'.padStart(8)}${'tokens'.padStart(12)}${'skipped'.padStart(10)}` +
      `${'saved'.padStart(12)}` +
      `${'re-read'.padStart(12)}`,
  );
  for (const row of summary.surfaces) {
    console.log(
      `  ${row.surface.padEnd(14)}${String(row.injected).padStart(8)}${String(row.tokens).padStart(12)}` +
        `${String(row.skipped).padStart(10)}${String(row.tokensAvoided).padStart(12)}` +
        `${String(row.tokensReread).padStart(12)}`,
    );
  }
  console.log('');
  console.log(
    `  Total sent: ${summary.totalTokens} tokens. Saved by skipping unchanged blocks: ${summary.totalTokensAvoided}.`,
  );
  console.log(
    `  Re-read by later model calls until compaction: ${summary.totalTokensReread} tokens,` +
      ` counted for ${summary.rereadSessions} of ${summary.hookSessions} sessions.`,
  );
  if (summary.meanTokensPerSession > 0) {
    console.log(
      `  Mean per session (rows with a session id): ${summary.meanTokensPerSession} tokens.`,
    );
  }
  console.log(
    '  Re-reads are counted for hook and compact-resume blocks when a session ends; ' +
      'other surfaces, and open or crashed sessions, show sent only.',
  );
  console.log(
    "  Re-reads usually bill at the provider's cached-input rate, a fraction of the full input price.",
  );
}

/** `hippo failures [--days <n>] [--json] [--global]`: failed tool calls by outcome, and repeats
 * across sessions. */
export async function handleFailures({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  // The store the capture-error hook writes to; a report never creates one.
  const root = boolFlag(flags, 'global') ? cliGlobalRoot() : hookStoreRoot(hippoRoot);
  requireInit(root);
  const ctx = cliApiContext(root, tenantId);
  const days = positiveIntFlag(flags, 'days');
  const summary = await api.failureSummary(ctx, { days });
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const windowDays = days ?? DEFAULT_REPORT_WINDOW_DAYS;
  const kept =
    windowDays > FAILURE_LOG_RETENTION_DAYS
      ? ` (rows are kept ${FAILURE_LOG_RETENTION_DAYS} days)`
      : '';
  if (summary.total === 0) {
    console.log(`No failed tool calls recorded in the last ${windowDays} days${kept}.`);
    return;
  }
  printFailureReport(
    summary,
    `Failed tool calls seen by the capture-error hook, last ${windowDays} days${kept}\n`,
  );
}

function printFailureReport(summary: api.FailureSummary, heading: string): void {
  const o = summary.outcomes;
  const errors = o.stored + o.duplicate + o['store-failed'];
  const unsaved = o['store-failed'] > 0 ? `, ${o['store-failed']} could not be saved` : '';
  const rows: ReadonlyArray<readonly [string, number, string]> = [
    ['errors', errors, `(${o.stored} new, ${o.duplicate} already in memory${unsaved})`],
    ['routine', o['skipped-routine'], ''],
    ['interrupted', o['skipped-interrupt'], ''],
    ['unreadable', o['skipped-invalid'], ''],
    ['not saved', o['skipped-scope'] ?? 0, '(the session read restricted notes)'],
  ];
  console.log(heading);
  for (const [label, count, note] of rows) {
    console.log(`  ${label.padEnd(13)}${String(count).padStart(6)}  ${note}`.trimEnd());
  }
  // Counts, not a rate: a share means little without a holdout arm to compare against.
  if (summary.rated > 0) {
    const noSession = errors - summary.rated;
    const unrated = noSession > 0 ? ` ${noSession} more had no session id.` : '';
    console.log(
      `\n  Repeats: ${summary.repeats} of ${summary.rated} errors first happened in another session.${unrated}`,
    );
  }
}

export async function handleCorrectionLatency({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  requireInit(hippoRoot);
  const report = await correctionLatencyReport(cliApiContext(hippoRoot, tenantId));
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.count === 0) {
    console.log('No supersessions found. Correction latency is undefined.');
  } else {
    const fmt = (ms: number | null) => {
      if (ms === null) return 'n/a';
      if (ms < 1000) return `${ms}ms`;
      if (ms < MINUTE_MS) return `${(ms / 1000).toFixed(1)}s`;
      if (ms < HOUR_MS) return `${(ms / MINUTE_MS).toFixed(1)}m`;
      return `${(ms / HOUR_MS).toFixed(1)}h`;
    };
    console.log(
      `Corrections: ${report.count} total (${report.extractionCount} extraction-driven, ${report.manualCount} manual)`,
    );
    console.log(
      `Latency p50: ${fmt(report.p50Ms)}, p95: ${fmt(report.p95Ms)}, max: ${fmt(report.maxMs)}`,
    );
    if (report.extractionCount === 0 && report.manualCount > 0) {
      console.log(
        `\nAll ${report.manualCount} corrections were manual supersedes: no measurable observation lag.`,
      );
      console.log(
        `To measure latency, route corrections through extraction (set new.extracted_from to the raw receipt).`,
      );
    }
  }
}

export async function handleProvenance({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  requireInit(hippoRoot);
  const coverage = await provenanceCoverageReport(cliApiContext(hippoRoot, tenantId));
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(coverage, null, 2));
  } else if (coverage.rawTotal === 0) {
    console.log('No kind=raw memories present. Coverage gate trivially satisfied.');
  } else {
    const pct = (coverage.coverage * 100).toFixed(1);
    console.log(
      `Provenance coverage: ${coverage.rawWithEnvelope}/${coverage.rawTotal} raw rows envelope-complete (${pct}%)`,
    );
    if (coverage.gaps.length > 0) {
      console.log(`\nGaps:`);
      for (const g of coverage.gaps) {
        console.log(`  ${g.id}: missing ${g.missing.join(', ')}`);
      }
    }
  }
  if (boolFlag(flags, 'strict') && coverage.coverage < 1) {
    throw new CliExit(1);
  }
}

export async function handleDoctor({ tenantId, flags }: CommandContext): Promise<void> {
  const report = await runDoctor({
    version: readPackageVersion(),
    tenantId,
    diagnosticsBodies: (root) => defaultDiagnostics(root, cliGlobalRoot()),
  });
  console.log(boolFlag(flags, 'json') ? JSON.stringify(report, null, 2) : formatDoctor(report));
  if (!report.ok) throw new CliExit(1);
}

export async function handleSupportBundle({ tenantId, flags }: CommandContext): Promise<void> {
  const outFlag = stringFlagOrExit(flags, 'out');
  if (outFlag === '') {
    fail('--out requires a file path.');
  }
  const includeLogs = boolFlag(flags, 'include-logs');
  const home = envHomeDir() || os.homedir();
  const now = new Date();
  const bundle = await buildSupportBundle({
    cwd: process.cwd(),
    home,
    version: PACKAGE_VERSION,
    tenantId,
    includeLogs,
    now,
    diagnosticsBodies: (root) => defaultDiagnostics(root, cliGlobalRoot()),
  });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const file = outFlag ?? path.join(process.cwd(), `hippo-support-${stamp}.json`);
  const json = JSON.stringify(bundle, null, 2);
  try {
    fs.writeFileSync(file, `${json}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (errorCode(err) === 'EEXIST') {
      printError(`${file} already exists; pass --out to choose another file. Nothing was written.`);
    } else {
      printError(errorMessage(err));
    }
    throw new CliExit(1);
  }
  const kb = Math.round(Buffer.byteLength(json) / 1024);
  console.log(`Wrote ${file} (${kb} KB).`);
  console.log(
    includeLogs
      ? `It holds versions, doctor checks, config with secrets removed, store counts, ` +
          `and the last ${TAIL_MAX_LINES} lines of ` +
          'each hippo log with known secret shapes removed. Those log lines can quote memory text. ' +
          'Read it before you attach it to a ticket.'
      : 'It holds versions, doctor checks, config with secrets removed, store counts and log file names. ' +
          'It never holds memory text. Read it before you attach it to a ticket.',
  );
}

export async function handleInspect({ hippoRoot, tenantId, args }: CommandContext): Promise<void> {
  const id = oneIdArg(args);
  if (!id) {
    fail('Please provide a memory ID.');
  }
  await inspectMemory({ hippoRoot, tenantId, id });
}
