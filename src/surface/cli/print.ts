// Text printers for recall results, agent imports, task snapshots, session trails and handoffs.

import { shownEntry } from '../../api/recall/pieces.js';
import { confidenceLabel } from '../../base/memory/strength.js';
import { isUntrustedSource, printedTags } from '../../domain/trust/instruction-detect.js';
import type { TaskSnapshot, SessionEvent } from '../../base/ports/store/sessions.js';
import type { SessionHandoff } from '../../base/session/handoff.js';
import type { RerankStep, SearchResult } from '../../base/rank/search-types.js';
import { type RecallJsonRow, recallJsonRow } from '../../api/recall/rows.js';
import { type ImportReport, summaryLine } from '../../base/memory/agent-memory-report.js';
import {
  handoffSectionText,
  snapshotSectionText,
  snapshotText,
  sessionTrailText,
  handoffText,
  ownerMark,
  shownContent,
  sourceLink,
} from '../../api/context/context-render.js';
import type { ContextResult } from '../../api/context/context-types.js';
import { printError } from './output.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { savedText } from '../../base/memory/saved-day.js';
import { tailBehind } from '../../base/util/token-text.js';

export function fmt(n: number, digits = 2): string {
  return n.toFixed(digits);
}

export interface RecallEntryTextOptions {
  readonly r: SearchResult;
  readonly query: string;
  readonly showWhy: boolean;
  readonly isGlobal: boolean;
  readonly now: Date;
}

// What `hippo recall` prints for one result; the budget prices this same text.
export function recallEntryText({
  r,
  query,
  showWhy,
  isGlobal,
  now,
}: RecallEntryTextOptions): string {
  const e = r.entry;
  const label = confidenceLabel(e, now);
  const confLabel = label.warn ? `[${label.text}] ⚠️` : `[${label.text}]`;
  const bars = Math.round(e.strength * 10);
  // An untrusted row's tags print inside its frame, below.
  const untrusted = isUntrustedSource(e.tags);
  const tagsColumn = untrusted ? '' : `tags: ${e.tags.join(', ') || 'none'} | `;
  const graphMark = r.graphVia ? ` [graph: ${r.graphVia.hops}hop ${r.graphVia.relType}]` : '';
  const marks = (isSuperseded(e) ? ' [superseded]' : '') + ownerMark(e);
  const lines = [
    `--- ${e.id} [${e.layer}] ` +
      `${confLabel}${isGlobal ? ' [global]' : ''}${marks}${graphMark} ` +
      `score=${fmt(r.score, 3)} strength=${fmt(e.strength)}`,
    `    [${'█'.repeat(bars)}${'░'.repeat(10 - bars)}] ${tagsColumn}retrieved: ${e.retrievalCount}x`,
  ];
  if (showWhy) {
    // The row --json prints carries the same reason and envelope, so the two outputs never explain
    // a match apart.
    const { reason, envelope: env } = recallJsonRow({ r, query, showWhy: true, isGlobal, now });
    lines.push(
      `    source:${isGlobal ? ' [global]' : ' [local]'} | layer: [${e.layer}] | confidence: [${label.text}]`,
      `    reason: ${reason}`,
    );
    // An outside writer shapes an untrusted row's link, scope and owner, so they move inside the frame.
    const bare = untrusted ? { artifact_ref: null, scope: null, owner: null } : {};
    if (env) lines.push(...envelopeLines({ ...env, ...bare }));
    // The recall trace, e.g. "ranking: base 0.420 -> interference x0.30 -> 0.126 -> goal-boost
    // x1.50 -> 0.189".
    if (r.rerankTrace && r.rerankTrace.length > 0) lines.push(rankingLine(r.rerankTrace));
  }
  const inside = printedTags(e.tags) + (untrusted && showWhy ? whyFields(e) : '');
  lines.push('', tailBehind(shownContent(shownEntry(r), inside), savedText(e)), '');
  return lines.join('\n');
}

/** The envelope values an untrusted row prints inside its frame under --why. */
function whyFields(e: SearchResult['entry']): string {
  const link = sourceLink(e.artifactRef);
  const from = link === null ? '' : ` from=${link}`;
  const scope = e.scope ? ` scope=${e.scope}` : '';
  return `${from}${scope}${e.owner ? ` owner=${e.owner}` : ''}`;
}

function envelopeLines(env: NonNullable<RecallJsonRow['envelope']>): string[] {
  const lines = [`    kind: ${env.kind}`];
  if (env.scope) lines.push(`    scope: ${env.scope}`);
  if (env.owner) lines.push(`    owner: ${env.owner}`);
  if (env.artifact_ref) lines.push(`    artifact_ref: ${env.artifact_ref}`);
  if (env.session_id) lines.push(`    session_id: ${env.session_id}`);
  lines.push(`    confidence: ${env.confidence}`);
  return lines;
}

function rankingLine(trace: readonly RerankStep[]): string {
  const parts = [`base ${fmt(trace[0].scoreBefore, 3)}`];
  for (const step of trace) {
    parts.push(
      `${step.stage}${step.multiplier !== undefined ? ` x${fmt(step.multiplier, 2)}` : ''}`,
      fmt(step.scoreAfter, 3),
    );
  }
  return `    ranking: ${parts.join(' -> ')}`;
}

export function recallHeading(entries: number, tokens: number, query: string): string {
  return `Found ${entries} memories (${tokens} tokens) for: "${query}"\n`;
}

/** One line when an agent memory import moved anything; its warnings go to stderr. */
export function printAgentImport(report: ImportReport, indent = '   '): void {
  const line = summaryLine(report);
  if (line !== null) console.log(`${indent}${line}`);
  for (const warning of report.warnings) printError(`hippo: agent memories: ${warning}`);
}

export function printActiveTaskSnapshot(snapshot: TaskSnapshot): void {
  console.log(snapshotText(snapshot));
}

export function printSessionEvents(events: SessionEvent[]): void {
  console.log(events.length === 0 ? 'No session events found.' : sessionTrailText(events));
}

export function printHandoff(handoff: SessionHandoff): void {
  console.log(handoffText(handoff));
}

/** The continuity sections in print order (snapshot, handoff, session trail); a missing or empty
 * one is left out, and a section `modes` marks as a pointer prints as one. */
export function continuityTexts(
  snapshot: TaskSnapshot | null | undefined,
  handoff: SessionHandoff | null | undefined,
  events: SessionEvent[] | undefined,
  modes: Pick<ContextResult, 'snapshotMode' | 'handoffMode'> = {},
): string[] {
  const texts: string[] = [];
  if (snapshot) texts.push(snapshotSectionText(snapshot, modes.snapshotMode ?? 'full'));
  if (handoff) texts.push(handoffSectionText(handoff, modes.handoffMode ?? 'full'));
  if (events && events.length > 0) texts.push(sessionTrailText(events));
  return texts;
}
