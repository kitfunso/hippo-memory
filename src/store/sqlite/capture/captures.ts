// hippo.db's Captures: the whole batch on one handle, opened with openStore since a write sets up
// the mirror folders.
import type { DatabaseSyncLike } from '../../../db/index.js';
import { isUserMessage, USER_RULE_TAG, type MemoryEntry } from '../../../base/memory/entry.js';
import type { HeldText } from '../../../base/ports/store/types.js';
import { captureQuestion } from '../../../base/records/forgotten-value.js';
import {
  duplicateKey,
  heldTextKeys,
  identityText,
  storedTextKeys,
} from '../../../base/util/same-text.js';
import {
  canStopRule,
  isFileCopy,
  isLiveUserRule,
  retiredBefore,
  retiredSpans,
  ruleReplaces,
  ruleRetires,
  saidAfter,
  type RetireCandidate,
} from '../../../base/memory/rule-replaces.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import { supersedeInTx, writeEntryMirrors } from '../entries/entry-writes.js';
import { passFactsToTwins } from '../entries/merge-sources.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { stampOriginProject } from '../entries/entry-row.js';
import { gatedWrite } from './gated-write.js';
import { askInWrite } from '../review/forgotten.js';
import { updateStatsUnlessBusy } from '../entries/index-and-stats.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import type {
  CaptureDedup,
  CaptureWriteOptions,
  CapturedOutcome,
  Captures,
  TextsHoldingOptions,
} from '../../../base/ports/store/capture.js';
import { isAgentWorded } from '../../../base/memory/agent-words.js';
import { listTextsHolding } from '../recall/candidates.js';
import { EVERY_SCOPE, originInSql, saveScopeSql } from '../runtime/rule-sql.js';
import type { SqlFragment } from '../../../db/sql.js';
import { parseJsonArray } from '../runtime/rows.js';
import { openStore } from '../runtime/handles.js';
import { bound, skipEmpty, type Bodies } from '../runtime/bound.js';

/** Every row for a whole-store reader, `scope` beside the open rows for a save into it, else the
 * listTextsHolding default. */
function admitRule({ everyScope, scope }: TextsHoldingOptions): SqlFragment | undefined {
  if (everyScope) return EVERY_SCOPE;
  return scope ? saveScopeSql(scope) : undefined;
}

/** The texts that stop a stated rule: those of the rows that it does not replace. */
function ruleStops(
  rows: readonly HeldText[],
  project: readonly string[],
  saidAt: string | undefined,
  sharedRules: boolean | undefined,
): Set<string> {
  return storedTextKeys(
    rows.filter(
      (row) =>
        canStopRule(row, project, sharedRules) &&
        !isFileCopy(row) &&
        !ruleReplaces(row, project) &&
        !retiredBefore(row, saidAt),
    ),
  );
}

/** The rows under `dedup` that may hold an entry's text. */
function heldRows(
  db: DatabaseSyncLike,
  entries: readonly MemoryEntry[],
  dedup: CaptureDedup,
): HeldText[] {
  const texts = entries.map(identityText);
  const admit = admitRule(dedup);
  const { tenantId, project } = dedup;
  return listTextsHolding(db, { tenantId, texts, project, admit });
}

/** The caller's rule project names when the stamped rule carries one of them, else none. */
function ruleProjectNames(rule: MemoryEntry, dedup: CaptureDedup): readonly string[] {
  const origin = rule.originProject;
  return origin && dedup.ruleProject?.includes(origin) ? dedup.ruleProject : [];
}

/** The ids of the held copies of the stamped rule's text that the rule replaces. */
function copiesTheRuleReplaces(
  rows: readonly HeldText[],
  rule: MemoryEntry,
  project: readonly string[],
): string[] {
  const key = duplicateKey(identityText(rule));
  return rows.flatMap(({ id, ...row }) =>
    id !== undefined && ruleReplaces(row, project) && heldTextKeys(row).includes(key) ? [id] : [],
  );
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface SpanRow {
  id: string;
  content: string;
  created: string;
  valid_from: string | null;
  pinned: number;
  tags_json: string;
  source: string;
  origin_project: string | null;
  superseded_by: string | null;
  confidence: string;
  scope: string | null;
}

// A substring read: listTextsHolding matches whole texts only.
function rowsNamingSpan(
  db: DatabaseSyncLike,
  tenantId: string,
  project: readonly string[],
  span: string,
  newId: string,
): (RetireCandidate & Pick<MemoryEntry, 'created' | 'validFrom'>)[] {
  const rows = cachedStatement(
    db,
    'SELECT id, content, created, valid_from, pinned, tags_json, source, origin_project, ' +
      'superseded_by, confidence, scope ' +
      `FROM memories WHERE tenant_id = ? AND pinned = 1 AND id != ? AND ${originInSql(project)} ` +
      'AND instr(content, ?) > 0',
  ).all(tenantId, newId, ...project, `\`${span}\``) as SpanRow[];
  return rows.map((row) => ({
    id: row.id,
    content: row.content,
    created: row.created,
    validFrom: row.valid_from ?? row.created,
    pinned: row.pinned === 1,
    tags: parseJsonArray(row.tags_json),
    source: row.source,
    originProject: row.origin_project,
    supersededBy: row.superseded_by,
    confidence: row.confidence,
    scope: row.scope,
  }));
}

/** A stated rule this batch wrote, its project names, and the person's turns after it. */
interface WrittenRule {
  readonly entry: MemoryEntry;
  readonly project: readonly string[];
  readonly turnsFromEnd: number | undefined;
}

/** Where a rule of the batch falls in the order of saying. */
interface SaidKey {
  readonly turnsFromEnd: number;
  readonly reverses: number;
  readonly index: number;
}

function bySaidOrder(a: SaidKey, b: SaidKey): number {
  return b.turnsFromEnd - a.turnsFromEnd || a.reverses - b.reverses || a.index - b.index;
}

/** Each rule's rank in one order of saying: by turn alone, since the two extractors read a turn
 * differently, then a turn's reversals after its plain rules, then batch order; batch order alone
 * when a turn is unknown. One order, so no two rules of a batch retire each other. */
function saidRanks(rules: readonly WrittenRule[]): number[] {
  const placed = rules.every((rule) => rule.turnsFromEnd !== undefined);
  const keys = rules.map((rule, index): SaidKey => {
    if (!placed) return { turnsFromEnd: 0, reverses: 0, index };
    const reverses = Math.sign(retiredSpans(rule.entry.content).length);
    return { turnsFromEnd: rule.turnsFromEnd ?? 0, reverses, index };
  });
  const rank: number[] = [];
  keys.sort(bySaidOrder).forEach(({ index }, at) => {
    rank[index] = at;
  });
  return rank;
}

/** A chat saved late can bring a rule that a different chat has already ended. The first correction
 * after it ended it, even if a newer rule has replaced that correction since. */
function laterCorrection(
  db: DatabaseSyncLike,
  { entry, project }: WrittenRule,
  batch: ReadonlyMap<string, number>,
  saidAt: string,
): string | undefined {
  const spans = new Set([...entry.content.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]));
  const corrections = [...spans]
    .filter((span) => ruleRetires(entry, project, span))
    .flatMap((span) =>
      rowsNamingSpan(db, entry.tenantId, project, span, entry.id).filter(
        (row) =>
          !batch.has(row.id) &&
          isLiveUserRule({ ...row, supersededBy: null }) &&
          saidAfter(row, saidAt) &&
          retiredSpans(row.content).includes(span),
      ),
    );
  corrections.sort((a, b) => Date.parse(a.validFrom) - Date.parse(b.validFrom));
  return corrections[0]?.id;
}

/** Turn order decides within a batch. Across chats only known times can overturn save order. */
function settleRules(
  db: DatabaseSyncLike,
  rows: readonly HeldText[],
  rules: readonly WrittenRule[],
  actor: string,
): Set<string> {
  const batch = new Map(rules.map((rule, i) => [rule.entry.id, i]));
  const rank = saidRanks(rules);
  const retired = new Set<string>();
  const retire = (tenantId: MemoryEntry['tenantId'], id: string, newId: string): void => {
    if (supersedeInTx(db, { tenantId, id, newId, actor })) retired.add(id);
  };
  rules.forEach((rule, i) => {
    const { entry, project } = rule;
    const { tenantId, id: newId } = entry;
    for (const id of copiesTheRuleReplaces(rows, entry, project)) {
      // The same words said again leave the facts read out of them true.
      passFactsToTwins(db, [{ id, twinId: newId }]);
      retire(tenantId, id, newId);
    }
    if (project.length === 0) return;
    const saidAt = entry.validFrom === entry.created ? undefined : entry.validFrom;
    for (const span of retiredSpans(entry.content)) {
      for (const row of rowsNamingSpan(db, tenantId, project, span, newId)) {
        const j = batch.get(row.id);
        if (j === undefined ? saidAfter(row, saidAt) : rank[j] > rank[i]) continue;
        if (ruleRetires(row, project, span)) retire(tenantId, row.id, newId);
      }
    }
    if (saidAt === undefined || retired.has(newId)) return;
    const later = laterCorrection(db, rule, batch, saidAt);
    if (later) retire(tenantId, newId, later);
  });
  // The mark commits with the retirement, so a rewrite that fails or never runs is redone on a
  // later open, and a store rebuilt from its mirrors keeps the rule retired.
  markMirrorsDue(db, [...retired]);
  return retired;
}

/** A row this capture retired is rewritten from the store as it now stands. */
function mirrorCaptured(
  db: DatabaseSyncLike,
  files: StoreFiles,
  written: readonly MemoryEntry[],
  retired: ReadonlySet<string>,
): void {
  for (const entry of written) {
    if (!retired.has(entry.id)) writeEntryMirrors(db, files.hippoRoot, entry);
  }
  if (retired.size > 0) deferDueMirrors(files);
}

/** A message is the transcript and an item is what capture made of it, so each lane dedupes only
 * against its own rows, and a held message never stops a rule. What the agent said by itself has no
 * file for the team, so it stops only the agent's own repeat. */
function heldLanes(
  db: DatabaseSyncLike,
  entries: readonly MemoryEntry[],
  dedup: CaptureWriteOptions['dedup'],
) {
  const all = heldRows(db, entries, dedup);
  const rows = all.filter((row) => !isUserMessage(row));
  const persons = rows.filter((row) => !isAgentWorded(row));
  return {
    rows,
    persons,
    held: storedTextKeys(rows),
    heldPersons: storedTextKeys(persons),
    heldMessages: storedTextKeys(all.filter(isUserMessage)),
  };
}

/** One outcome per entry, in order, in one transaction that reads the caller's dedup again
 * first, so a text another writer stored since that read is skipped; mirrors and stats follow
 * the commit. */
function writeCapturedEntries(
  db: DatabaseSyncLike,
  files: StoreFiles,
  entries: readonly MemoryEntry[],
  opts: CaptureWriteOptions,
): CapturedOutcome[] {
  const written: MemoryEntry[] = [];
  const rules: WrittenRule[] = [];
  let retired = new Set<string>();
  const actor = opts.actor ?? CLI_ACTOR;
  const stampedEntries = entries.map((entry) => stampOriginProject(files, entry));
  const question = captureQuestion(stampedEntries, opts);
  const outcomes = askInWrite(db, 'capture_write', question, (isForgotten) => {
    const { rows, persons, ...keys } = heldLanes(db, entries, opts.dedup);
    const each = entries.map((entry, i): CapturedOutcome => {
      const stamped = stampedEntries[i];
      // A stated rule replaces an unpinned or untagged-pin capture copy of its own project, which
      // would hide it from the hooks.
      const project = entry.tags.includes(USER_RULE_TAG)
        ? ruleProjectNames(stamped, opts.dedup)
        : null;
      const stops = isUserMessage(entry)
        ? keys.heldMessages
        : project
          ? ruleStops(persons, project, opts.saidAt?.[i], opts.dedup.sharedRules)
          : isAgentWorded(entry)
            ? keys.held
            : keys.heldPersons;
      if (stops.has(duplicateKey(identityText(entry)))) return 'skipped';
      if (isForgotten(i)) return 'rejected';
      // One rejected entry must not abort the rest of this capture's entries. A person wrote a
      // message, as with imported notes, and the worth check drops a one-line fact.
      const worthCheck = !isUserMessage(stamped);
      const outcome = gatedWrite(db, files, stamped, { actor: opts.actor, worthCheck });
      if (outcome === 'skipped:rejected') return 'rejected';
      if (outcome !== 'written') return 'skipped';
      if (project) rules.push({ entry: stamped, project, turnsFromEnd: opts.turnsFromEnd?.[i] });
      written.push(stamped);
      return 'captured';
    });
    retired = settleRules(db, rows, rules, actor);
    return each;
  });
  mirrorCaptured(db, files, written, retired);
  if (!opts.lean && written.length > 0) {
    const remembered = written.length;
    updateStatsUnlessBusy(db, files, { remembered }, `saved ${remembered}`);
  }
  return outcomes;
}

const capturedTextsBodies: Bodies<Pick<Captures, 'textsHolding'>> = {
  textsHolding: (db, tenantId, texts, opts = {}) =>
    listTextsHolding(db, {
      tenantId,
      texts,
      project: opts.project,
      admit: admitRule(opts),
      anyHolder: opts.anyHolder,
    }),
};

export function sqliteCaptures({ on, files }: Handles): Captures {
  const { write } = bound<Pick<Captures, 'write'>>(
    on,
    { write: (db, ...args) => writeCapturedEntries(db, files, ...args) },
    openStore,
  );
  return {
    write: skipEmpty(write, () => []),
    ...bound(on, capturedTextsBodies, openStore),
  };
}
