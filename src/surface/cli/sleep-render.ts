// The text `hippo sleep` prints for an api.sleep result, kept pure so tests read the lines
// directly.

import type * as api from '../../api/index.js';
import { renderAmbientSummary } from '../../base/memory/ambient.js';
import { plural } from '../../base/util/format.js';
import { sleepEventLines } from '../render/sleep-events.js';
import { sleepWasRefused } from '../../api/sleep/one-sleep.js';

/**
 * The lines `hippo sleep` prints for an api.sleep result; pure, so the snapshot tests read them
 * without a console spy.
 */
export function sleepResultLines(result: api.SleepResult, globalFlag = ''): string[] {
  if (sleepWasRefused(result)) {
    return [
      `A sleep is already running on this store (since ${result.alreadyRunning.since}), ` +
        'so this one skipped consolidation.',
    ];
  }
  return [
    ...sleepCountLines(result, globalFlag),
    ...(result.dryRun ? ['\n(dry run  - nothing written)'] : []),
    ...sleepDedupeAndAuditLines(result),
    ...sleepShareAndGraphLines(result),
    ...embeddedLines(result, globalFlag),
    ...sortedPairLines(result),
    ...closedOldLines(result),
  ];
}

function closedOldLines({ closedOld }: api.SleepResult): string[] {
  if (!closedOld) return [];
  const notes = plural(closedOld.length, 'old note');
  const each = closedOld.flatMap(({ oldId, newId, tenantId, otherTenant, oldText, newText }) => {
    const words = oldText === undefined ? '' : `  "${oldText}" -> "${newText}"`;
    const where = otherTenant ? ` (with HIPPO_TENANT=${tenantId})` : '';
    return [`  ${oldId} -> ${newId}${words}`, `  Wrong? hippo supersede --undo ${oldId}${where}`];
  });
  return [`\nClosed ${notes} that a newer one replaced (small model):`, ...each];
}

function sortedPairLines({ sortedPairs }: api.SleepResult): string[] {
  if (!sortedPairs) return [];
  const { replaced, clash, same } = sortedPairs;
  return [`\nSorted pairs: ${replaced} replaced, ${clash} clash, ${same} same (hippo conflicts)`];
}

function embeddedLines({ embedded }: api.SleepResult, globalFlag: string): string[] {
  if (!embedded) return [];
  const { notes, more } = embedded;
  const had = `\nEmbedded ${plural(notes, 'note')} that had no search vector.`;
  if (!more) return [had];
  const now = `\`hippo embed${globalFlag}\` embeds every memory now`;
  return [had, `There can be more: the next sleep goes on, or ${now}.`];
}

function heldLine({ held, dryRun }: api.SleepResult, globalFlag: string): string[] {
  if (!held) return [];
  const { junk, merges } = held;
  const parts = [junk > 0 ? `${junk} junk` : '', merges > 0 ? plural(merges, 'merge') : ''];
  const count = `${junk + merges} (${parts.filter((p) => p !== '').join(', ')})`;
  return [
    dryRun
      ? `   Would hold for review: ${count}`
      : `   Held for review:   ${count}  (hippo quarantine${globalFlag} to list)`,
  ];
}

function sleepCountLines(result: api.SleepResult, globalFlag: string): string[] {
  const lines = [
    `Running consolidation${result.dryRun ? ' (dry run)' : ''}...`,
    `\nResults:`,
    `   Active memories:  ${result.active}`,
    `   Removed (decayed): ${result.removed}`,
  ];
  // Only when dormant.enabled moved something, so every other render stays byte-identical.
  if (result.dormant !== undefined && result.dormant > 0) {
    lines.push(`   Kept dormant:      ${result.dormant}  (hippo dormant to list)`);
  }
  if (result.dormantExpired !== undefined && result.dormantExpired > 0) {
    lines.push(`   Expired dormant:   ${result.dormantExpired}  (past dormant.retentionDays)`);
  }
  lines.push(
    `   Merged episodic:   ${result.mergedEpisodic}`,
    `   New semantic:      ${result.newSemantic}`,
    ...heldLine(result, globalFlag),
  );
  if (result.events && result.events.length > 0) {
    lines.push('\nDetails:', ...sleepEventLines(result.events, result.dryRun));
  }
  return lines;
}

function sleepDedupeAndAuditLines(result: api.SleepResult): string[] {
  const lines: string[] = [];
  if (result.deduped && result.deduped.removed > 0) {
    const { removed, semDups, epiDups, crossDups } = result.deduped;
    const parts: string[] = [];
    if (semDups > 0) parts.push(`${semDups} redundant semantic patterns`);
    if (epiDups > 0) parts.push(`${epiDups} duplicate episodic lessons`);
    if (crossDups > 0) parts.push(`${crossDups} cross-layer duplicates`);
    lines.push(
      `\n${
        result.dryRun ? 'Would dedupe' : 'Deduped'
      } ${removed} duplicates (${parts.join(', ')}). ${result.dryRun ? 'Would keep' : 'Kept'} stronger copies.`,
    );
  }
  if (result.audit) {
    if (result.audit.errorsRemoved > 0) {
      lines.push(
        `\nAudit: ${result.dryRun ? 'would remove' : 'removed'} ${result.audit.errorsRemoved} junk memories (too ` +
          `short/empty).`,
      );
    }
    if (result.audit.warningCount > 0) {
      lines.push(
        `Audit: ${result.audit.warningCount} low-quality memories detected (run \`hippo audit\` for details).`,
      );
    }
  }
  return lines;
}

function sleepShareAndGraphLines(result: api.SleepResult): string[] {
  const lines: string[] = [];
  if (result.shared !== undefined && result.shared > 0) {
    lines.push(`\nAuto-shared ${result.shared} high-value memories to global store.`);
  }
  if (result.secretSkipped !== undefined && result.secretSkipped > 0) {
    // The secret veto is never silent.
    lines.push(
      `\nAuto-share: withheld ${result.secretSkipped} secret-flagged ` +
        `${result.secretSkipped === 1 ? 'memory' : 'memories'} (secret veto).`,
    );
  }
  if (result.ambient) lines.push(`\n${renderAmbientSummary(result.ambient)}`);
  if (result.graph && result.graph.tenants > 0) {
    const { tenants, entities, relations } = result.graph;
    lines.push(
      `\nGraph: rebuilt ${plural(tenants, 'tenant')} (${entities} entities, ${relations} relations).`,
    );
  }
  return lines;
}
