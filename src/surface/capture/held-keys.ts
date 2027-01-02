// Which texts the store already holds, so capture writes each note and stated rule once.
import { isUserMessage, USER_MESSAGE_TAG } from '../../base/memory/entry.js';
import { duplicateKey, storedTextKeys } from '../../base/util/same-text.js';
import {
  canStopRule,
  isFileCopy,
  retiredBefore,
  ruleReplaces,
} from '../../base/memory/rule-replaces.js';
import { isAgentWorded } from '../../base/memory/agent-words.js';
import { isCertainReason, storedDefect } from '../../base/memory/memory-quality.js';
import { isStatedRule, type BoldTwin, type ExtractedItem } from './extract.js';
import type { CaptureDedup } from '../../base/ports/store/capture.js';
import type { HeldText } from '../../base/ports/store/types.js';
import type { StoreGroups } from '../../base/ports/store.js';

/** A message is the transcript and an item is what capture made of it, so each dedupes in its own
 * lane: the same text can be both, and a held message never stops a rule. */
export function laneKey(item: {
  readonly content: string;
  readonly tags?: readonly string[];
}): string {
  const key = duplicateKey(item.content);
  return isUserMessage(item) ? `${USER_MESSAGE_TAG}\n${key}` : key;
}

/** Held keys, each twin's clean text too when a held row has its old text and repair keeps that
 * row: a pinned row, or one whose text is no certain defect. A held message adds its lane key. */
export function heldKeysOf(all: readonly HeldText[], twins: readonly BoldTwin[]): Set<string> {
  const rows = all.filter((row) => !isUserMessage(row));
  const keys = storedTextKeys(rows);
  for (const key of twinKeys(rows, twins)) keys.add(key);
  for (const row of all) if (isUserMessage(row)) keys.add(laneKey(row));
  return keys;
}

/** The held keys that also stop a stated rule written for `ruleProject` (its names): every copy
 * but a file's and one the store's write replaces, which holds the rule's exact text, so a bold
 * twin still stops it. */
export function ruleHeldKeysOf(
  all: readonly HeldText[],
  twins: readonly BoldTwin[],
  ruleProject: readonly string[],
  sharedRules?: boolean,
): Set<string> {
  const rows = all.filter(
    (row) => !isUserMessage(row) && !isFileCopy(row) && canStopRule(row, ruleProject, sharedRules),
  );
  const keys = storedTextKeys(rows.filter((row) => !ruleReplaces(row, ruleProject)));
  for (const key of twinKeys(rows, twins)) keys.add(key);
  return keys;
}

function twinKeys(rows: readonly HeldText[], twins: readonly BoldTwin[]): string[] {
  const keys = storedTextKeys(rows);
  const pinned = storedTextKeys(rows.filter((row) => row.pinned));
  return twins
    .filter(({ old }) =>
      (isCertainReason(storedDefect(old)) ? pinned : keys).has(duplicateKey(old)),
    )
    .map((twin) => duplicateKey(twin.clean));
}

/** The held keys, and those that also stop a stated rule. */
export interface HeldKeys {
  readonly keys: Set<string>;
  readonly ruleKeys: ReadonlySet<string>;
}

// Dedup only against rows this capture's reader sees: another tenant's or project's rows are
// hidden, so they must not stop its own copy.
// Never against the agent's own words, which have no file for the team.
export async function storedKeysInView(
  store: Pick<StoreGroups, 'captures'>,
  { tenantId, project, everyScope, ruleProject = [], sharedRules }: CaptureDedup,
  extracted: readonly ExtractedItem[],
  twins: readonly BoldTwin[],
): Promise<HeldKeys> {
  // The lookup matches stored text exactly, so it also asks for the lines as capture once stored them.
  const texts = [...extracted.map((item) => item.content), ...twins.map((twin) => twin.old)];
  const held = await store.captures.textsHolding(tenantId, texts, { project, everyScope });
  const rows = held.filter((row) => !isAgentWorded(row));
  const ruleKeys = ruleHeldKeysOf(rows, twins, ruleProject, sharedRules);
  for (const item of extracted.filter(isStatedRule)) {
    const stopping = rows.filter((row) => !retiredBefore(row, item.saidAt));
    const key = duplicateKey(item.content);
    if (!ruleHeldKeysOf(stopping, twins, ruleProject, sharedRules).has(key)) ruleKeys.delete(key);
  }
  return { keys: heldKeysOf(rows, twins), ruleKeys };
}
