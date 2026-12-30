// Store health and admin tool handlers: base rates, status, conflicts, resolve, share and peers.

import { ConflictError, NotFoundError } from '../../base/errors/api-errors.js';
import { parseMemoryIdInput } from '../../base/memory/memory-id.js';
import { predictionBaserate } from '../../api/objects/predictions.js';
import { conflictListOpen, conflictPages, conflictResolve } from '../../api/memories/conflicts.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import {
  mcpApiContext,
  ownsServerCwd,
  type GroupToolCall,
  type LocalToolCall,
} from './protocol.js';
import { localProject } from './recall-tools.js';
import { inGlobalStore } from '../../base/scope/project-identity.js';
import { sharePeers, shareToGlobal } from '../../api/sharing.js';
import { MAX_ID_LEN, MAX_SHORT_FIELD_LEN } from '../../base/util/limits.js';
import { boolArg, numberArg, optionalStringArg, stringArg } from './tool-args.js';
import { localDay, tailBehind } from '../../base/util/token-text.js';
import { bracketedDay, savedDay } from '../../base/memory/saved-day.js';
import { AT_RISK_BELOW } from '../../base/memory/strength-bands.js';
import { isRestrictedScope, storeActorOf } from '../../base/scope/recall-scope.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { sharedStoreOf, type Context } from '../../api/types.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import { MCP_PREVIEW_CHARS } from './tool-text.js';

const BASERATE_DECIMALS = 3;

const NOT_RESOLVED = 'Could not resolve. Check the conflict ID and --keep value.';

export async function runPredictBaserateTool({
  args,
  api,
}: GroupToolCall<'objects'>): Promise<string> {
  // Text-only reply, matching the other MCP tools; the group's read writes the audit row, so no
  // surface can skip it.
  const classTag = stringArg(args, 'class_tag', MAX_ID_LEN).trim();
  if (!classTag) {
    return 'No class_tag provided. Usage: pass class_tag matching a class used in past predictions (e.g. "migration-effort").';
  }
  const baserate = await predictionBaserate(api, classTag);
  if (baserate.nClosed === 0) {
    return (
      `No closed predictions in class "${classTag}" yet. Create one with the CLI: hippo predict "<claim>" ` +
      `--class ${classTag} --estimate N, and close it with hippo predict close <id> --state closed --actual N ` +
      `once the actual outcome is known. ` +
      `Base rates need closed predictions with numeric actual_value to compute.`
    );
  }
  const lines: string[] = [baserate.summary, ''];
  lines.push(`n_closed:         ${baserate.nClosed}`);
  lines.push(`n_ratio_eligible: ${baserate.nRatioEligible}`);
  if (baserate.meanEstimate !== null) {
    lines.push(`mean_estimate:    ${baserate.meanEstimate.toFixed(BASERATE_DECIMALS)}`);
  }
  if (baserate.meanActual !== null) {
    lines.push(`mean_actual:      ${baserate.meanActual.toFixed(BASERATE_DECIMALS)}`);
  }
  if (baserate.meanRatio !== null) {
    lines.push(`mean_ratio:       ${baserate.meanRatio.toFixed(BASERATE_DECIMALS)}x`);
  }
  if (baserate.p50Ratio !== null) {
    lines.push(`p50_ratio:        ${baserate.p50Ratio.toFixed(BASERATE_DECIMALS)}x`);
  }
  if (baserate.mae !== null) {
    lines.push(`mae:              ${baserate.mae.toFixed(BASERATE_DECIMALS)}`);
  }
  return lines.join('\n');
}

export async function runStatusTool({ config, api }: GroupToolCall<'reports'>): Promise<string> {
  const tallies = await api.store.reports.memoryStatus(
    api.tenantId,
    api.infra.clock(),
    AT_RISK_BELOW,
    storeActorOf(api.actor),
  );
  const avgStrength = tallies.total > 0 ? (tallies.strengthSum / tallies.total).toFixed(2) : '0';
  return [
    `Memories: ${tallies.total} (${tallies.pinned} pinned, ${tallies.errors} errors)`,
    `Avg strength: ${avgStrength}`,
    `At risk (<${AT_RISK_BELOW}): ${tallies.atRisk}`,
    `Open conflicts: ${tallies.openConflicts}`,
    `Half-life default: ${config.defaultHalfLifeDays}d`,
  ].join('\n');
}

/** How many pairs show their two texts, so a store with a long list still answers in a short reply. */
const PAIRS_WITH_TEXT = 20;

/** The start of each memory of the pairs by id, since no MCP tool reads a memory by its id. A shared store
 * gives ids only, and so does a restricted scope: a recall there records who read the text. */
async function conflictTexts(api: Context, ids: readonly string[]): Promise<Map<string, string>> {
  if (sharedStoreOf(api)) return new Map();
  const rows = await api.store.entriesByIds([...new Set(ids)], api.tenantId);
  return new Map(
    rows
      .filter((e) => !isRestrictedScope(e.scope))
      .map((e) => [
        e.id,
        tailBehind(
          framedText(e.tags, truncateWithEllipsis(e.content, MCP_PREVIEW_CHARS, '…')),
          bracketedDay(savedDay(e)),
        ),
      ]),
  );
}

export async function runConflictsTool({
  ctx,
  hippoRoot,
  api,
}: GroupToolCall<'conflicts'>): Promise<string> {
  // The global store holds the pairs of every project, so there the reader's own project decides.
  const { machine } = ctx.infra;
  const reader = machine.isGlobalRoot(hippoRoot)
    ? inGlobalStore(localProject(hippoRoot, ownsServerCwd(ctx), machine))
    : undefined;
  const lines: string[] = [];
  let pairs = 0;
  for await (const page of conflictPages((p) =>
    conflictListOpen(api, { ...p, project: ctx.project ?? reader }),
  )) {
    const shown = page.conflicts.slice(0, Math.max(0, PAIRS_WITH_TEXT - pairs));
    const texts = await conflictTexts(
      api,
      shown.flatMap((c) => [c.memoryAId, c.memoryBId]),
    );
    pairs += page.conflicts.length;
    for (const c of page.conflicts) {
      lines.push(
        `conflict_${c.id}: ${c.memoryAId} <-> ${c.memoryBId} (score=${c.score.toFixed(2)}) — ${c.reason}`,
      );
      for (const id of [c.memoryAId, c.memoryBId]) {
        const text = texts.get(id);
        if (text !== undefined) lines.push(`  ${id}: ${text}`);
      }
    }
  }
  return lines.length === 0 ? 'No open conflicts.' : lines.join('\n');
}

export async function runResolveTool({ args, api }: GroupToolCall<'conflicts'>): Promise<string> {
  const conflictId = numberArg(args, 'conflict_id');
  const keepId = stringArg(args, 'keep', MAX_ID_LEN);
  const forget = boolArg(args, 'forget');
  const rejectLoser = boolArg(args, 'rejectLoser');
  const reason = optionalStringArg(args, 'reason', MAX_SHORT_FIELD_LEN);
  if (conflictId === undefined || !keepId) return 'Required: conflict_id and keep.';
  let result: Awaited<ReturnType<typeof conflictResolve>>;
  try {
    result = await conflictResolve(api, conflictId, { keepId, forget, rejectLoser, reason });
  } catch (err) {
    // A missing, unreachable or settled conflict answers alike, so the reply says nothing of a pair
    // the caller cannot touch.
    if (err instanceof NotFoundError || err instanceof ConflictError) return NOT_RESOLVED;
    throw err;
  }
  const action = rejectLoser
    ? 'rejected (tombstoned) and removed'
    : forget
      ? 'deleted'
      : 'weakened';
  const done = `Resolved conflict ${conflictId}: kept ${keepId}, ${action} ${result.loserId}`;
  // No path here: the caller may be on another machine.
  const globalStore = 'the folder of the global store ($HIPPO_HOME or ~/.hippo)';
  return [done, ...removalLines(result, globalStore), copyFailure(result, globalStore) ?? []]
    .flat()
    .join('\n');
}

export async function runShareTool({ args, ctx, store }: LocalToolCall): Promise<string> {
  const shareId = stringArg(args, 'id', MAX_ID_LEN);
  if (!shareId) return 'Required: id (memory ID to share).';
  const force = boolArg(args, 'force');
  const apiCtx = mcpApiContext(ctx);
  // The share reads the id in the caller's tenant only, so tenant A cannot copy tenant B's row to
  // the global store.
  const shared = await shareToGlobal({ ...apiCtx, store }, parseMemoryIdInput(shareId), { force });
  if (shared.kind === 'low-score') return 'Transfer score too low. Use force=true to override.';
  if (shared.kind === 'already-shared') {
    return `Already shared: the global store holds this text as [${shared.existingId}].`;
  }
  return `Shared [${shared.entry.id}] to global store. Source: ${shared.entry.source}`;
}

export async function runPeersTool({ ctx }: LocalToolCall): Promise<string> {
  // Tenant-scope peer discovery to the caller, as hippo_share does.
  const peers = await sharePeers(mcpApiContext(ctx));
  if (peers.length === 0) return 'No peers found.';
  return peers
    .map((p) => `${p.project}: ${p.count} memories (latest: ${localDay(p.latest)})`)
    .join('\n');
}
