// Text the MCP recall and context tools print, and what each printed piece costs the token budget.

import { shownEntry } from '../../api/recall/pieces.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import type { SessionEvent, TaskSnapshot } from '../../base/ports/store/sessions.js';
import { confidenceLabel } from '../../base/memory/strength.js';
import { shownText } from '../../base/memory/lead-in.js';
import { bracketedDay, savedDay } from '../../base/memory/saved-day.js';
import type { ContextCost } from '../../api/context/context-types.js';
import type { ContinuityBlock, RecallResult, RecallResultItem } from '../../api/recall/types.js';
import { formatHandoffEvidenceLine, type SessionHandoff } from '../../base/session/handoff.js';
import {
  ONLY_YOU_MARK,
  ownerMark,
  printedTokens,
  shownContent,
  sourceLink,
} from '../../api/context/context-render.js';
import { inFrame, isUntrustedSource, printedTags } from '../../domain/trust/instruction-detect.js';
import { detectAnchoring } from '../../api/recall/anchoring.js';
import { detectAvailabilityBias } from '../../api/availability.js';
import { estimateTokens, tailBehind } from '../../base/util/token-text.js';

export const MCP_PREVIEW_CHARS = 200;

// ── Format helpers ──

function handoffLines(h: SessionHandoff): string[] {
  const lines = [`- Summary: ${h.summary}`];
  if (h.nextAction) lines.push(`- Next action: ${h.nextAction}`);
  if ((h.artifacts ?? []).length > 0) lines.push(`- Artifacts: ${(h.artifacts ?? []).join(', ')}`);
  if (h.outcome) lines.push(`- Outcome: ${h.outcome}`);
  if (h.targetRuntime) lines.push(`- Target runtime: ${h.targetRuntime}`);
  if (h.cardId) lines.push(`- Card: ${h.cardId}`);
  if ((h.constraints ?? []).length > 0) {
    lines.push(`- Constraints: ${(h.constraints ?? []).join(', ')}`);
  }
  if (h.evidence) lines.push(`- Evidence: ${formatHandoffEvidenceLine(h.evidence)}`);
  return lines;
}

function trailLines(events: readonly SessionEvent[]): string[] {
  return events.map((e) => {
    const preview = truncateWithEllipsis(e.content, MCP_PREVIEW_CHARS, '…');
    return `- [${e.eventType}] ${preview}`;
  });
}

export function formatContinuityBlock(block: ContinuityBlock): string {
  const lines: string[] = ['## Continuity'];
  if (block.activeSnapshot) {
    lines.push('');
    lines.push('### Active Task Snapshot');
    lines.push(`- Task: ${block.activeSnapshot.task}`);
    lines.push(`- Summary: ${block.activeSnapshot.summary}`);
    lines.push(`- Next: ${block.activeSnapshot.nextStep}`);
  }
  if (block.sessionHandoff) {
    lines.push('');
    lines.push('### Session Handoff');
    lines.push(...handoffLines(block.sessionHandoff));
  }
  if (block.recentSessionEvents.length > 0) {
    lines.push('');
    lines.push('### Recent Session Trail');
    lines.push(...trailLines(block.recentSessionEvents));
  }
  if (lines.length === 1) {
    lines.push('');
    lines.push('(no active task snapshot, handoff, or recent events for this tenant)');
  }
  return lines.join('\n');
}

const NO_MEMORIES = 'No relevant memories found.';

function memoriesHeading(count: number): string {
  return `Found ${count} memories:\n`;
}

type FoundMemory = Pick<SearchResult, 'entry' | 'pieces'>;

function formatMemory(r: FoundMemory, now: Date): string {
  const conf = confidenceLabel(r.entry, now).text;
  const e = shownEntry(r);
  const link = sourceLink(e.artifactRef);
  const from = link === null ? '' : ` from=${link}`;
  const day = bracketedDay(savedDay(e));
  const facts = `strength=${e.strength.toFixed(2)}, id=${e.id}`;
  // An outside writer shapes an untrusted row's tags and link, so both print inside its frame.
  if (isUntrustedSource(e.tags)) {
    return `[${conf}]${ownerMark(e)} (${facts})\n${shownContent(e, printedTags(e.tags) + from)}${day}\n`;
  }
  const tags = e.tags.length > 0 ? ` tags: ${e.tags.join(', ')}` : '';
  const source = link === null ? '' : `, from=${link}`;
  return `[${conf}]${ownerMark(e)}${tags} (${facts}${source})\n${tailBehind(shownText(e), day)}\n`;
}

export function formatMemories(results: readonly FoundMemory[], now: Date): string {
  if (results.length === 0) return NO_MEMORIES;
  return [memoriesHeading(results.length), ...results.map((r) => formatMemory(r, now))].join('\n');
}

export interface RenderedRecall {
  anchoring: ReturnType<typeof detectAnchoring>;
  availability: ReturnType<typeof detectAvailabilityBias>;
  text: string;
  list: SearchResult[];
  /** The fresh-tail and summary rows printed after the list. */
  tailIds: readonly string[];
}

// api.retrieveRanking hands the ranking to a callback, so the render it produces comes back through
// this slot.
export interface RenderSlot {
  rendered?: RenderedRecall;
}

/** What a memory costs the budget at `now`: the text formatMemories prints for it. */
export const memoryCostAt =
  (now: Date) =>
  (r: FoundMemory): number =>
    printedTokens(formatMemory(r, now));

// The widest heading or the empty-list line, whichever costs more, so either prints inside the
// budget.
export function memoriesReserve(budget: number): number {
  return Math.max(printedTokens(memoriesHeading(budget)), estimateTokens(NO_MEMORIES));
}

export function snapshotPiece(s: TaskSnapshot): string {
  return [
    '## Active Task Snapshot',
    `- Task: ${s.task}`,
    `- Status: ${s.status}`,
    `- Updated: ${s.updatedAt}`,
    '',
    '### Summary',
    s.summary,
    '',
    '### Next step',
    s.nextStep,
    '',
    '',
  ].join('\n');
}

export function handoffPiece(h: SessionHandoff): string {
  return ['## Session Handoff', ...handoffLines(h), '', ''].join('\n');
}

export function trailPiece(events: readonly SessionEvent[]): string {
  return ['## Recent Session Trail', ...trailLines(events), '', ''].join('\n');
}

// Sections print ahead of the memories in hippo_context, so contextGet pays for each as printed
// before any memory.
export const contextCostAt = (now: Date): ContextCost => ({
  entry: memoryCostAt(now),
  fixed: (budget) => memoriesReserve(budget),
  // hippo_context passes no continuity opt-in, so the mode is always 'full' and the full piece is the price.
  snapshot: (s, _mode) => estimateTokens(snapshotPiece(s)),
  handoff: (h, _mode) => estimateTokens(handoffPiece(h)),
  trail: (events) => estimateTokens(trailPiece(events)),
});

// Rows the ranked list already shows drop out of this section, so pricing every row bounds what it
// prints.
export function tailSection(rows: RecallResultItem[]): string {
  if (rows.length === 0) return '';
  const lines: string[] = ['', '## Fresh tail / substituted summaries'];
  for (const r of rows) {
    const tag = r.isSummary ? '[summary]' : '[tail]';
    // A preview shows the memory itself: a lead-in first would fill the cut.
    const text = truncateWithEllipsis(r.content, MCP_PREVIEW_CHARS, '…');
    const head = tailBehind(inFrame(r.untrusted, text), bracketedDay(r.savedOn));
    const mine = r.onlyYou ? ONLY_YOU_MARK : '';
    if (r.isSummary && r.substitutedFor && r.substitutedFor.length > 0) {
      lines.push(`- ${tag}${mine} ${r.id} (covers ${r.substitutedFor.length} rows): ${head}`);
    } else {
      lines.push(`- ${tag}${mine} ${r.id}: ${head}`);
    }
  }
  return '\n' + lines.join('\n');
}

// The hint depends on the query alone, so the ranker's copy is the one shown; JSON.stringify fences
// the phrase.
export function planningSection(r: RecallResult): string {
  if (r.planningFallacyHint) {
    const h = r.planningFallacyHint;
    return (
      `## Planning fallacy hint\nClass: ${h.classTag}\n${h.baserateSummary}\n(detected: ` +
      `${JSON.stringify(h.detectedPhrase)})\n\n---\n\n`
    );
  }
  if (r.planningFallacyWatching) {
    const w = r.planningFallacyWatching;
    return (
      `## Planning fallacy watch\nReason: ${w.reason}\n${w.suggestion}\n(detected: ` +
      `${JSON.stringify(w.detectedPhrase)})\n\n---\n\n`
    );
  }
  return '';
}
