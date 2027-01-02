// hippo_forget, hippo_supersede and hippo_inspect: one memory by its exact id, in the caller's reach.
import { mapApiError } from '../../api/error-reply.js';
import { chatCopiesOf, forget, supersede } from '../../api/index.js';
import {
  memoryInReach,
  newerInReach,
  wordsNow,
  type WordsNow,
} from '../../api/memories/memory-reach.js';
import { openMemory, type OpenedMemory } from '../../api/memories/open-memory.js';
import { askedPrivate, notePrivateRead, recentPrivateReads } from '../../api/private-reads.js';
import { admitOriginWrite } from '../../api/project-write-gate.js';
import { sharedStoreOf, type Context } from '../../api/types.js';
import { ConflictError } from '../../base/errors/api-errors.js';
import { HttpError, rethrowIfRequestExpired } from '../../base/errors/http-errors.js';
import { RawAppendOnlyError } from '../../base/errors/raw-append-only.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { leavesTombstone } from '../../base/memory/keep-rules.js';
import { shownText } from '../../base/memory/lead-in.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { AT_RISK_BELOW, STRONG_FROM } from '../../base/memory/strength-bands.js';
import { isRestrictedScope, personalScopeOf } from '../../base/scope/recall-scope.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { plural } from '../../base/util/format.js';
import { MAX_CONTENT_LEN, MAX_ID_LEN } from '../../base/util/limits.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import { DAY_MS } from '../../base/util/time.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import { keepsTextLine } from '../render/keeps-text.js';
import { ToolRefusal } from './memory-tools.js';
import { mcpApiContext, type ToolCall } from './protocol.js';
import { toolProject } from './recall-tools.js';
import { stringArg } from './tool-args.js';

// The reply is the last copy of the words, so it holds far more than a preview.
const FORGOTTEN_TEXT_CHARS = 4000;
// No path here: the caller may be on another machine.
const GLOBAL_STORE = 'the folder of the global store ($HIPPO_HOME or ~/.hippo)';

/** Turns a typed refusal of the api into a tool result, which a model can read and act on. */
export async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    rethrowIfRequestExpired(err);
    const { status, message } = mapApiError(err);
    if (status >= 500 && status !== 503 && !(err instanceof HttpError)) throw err;
    throw new ToolRefusal(message, { cause: err });
  }
}

// One answer for every id out of reach, so nobody learns which ids there are.
const missing = (id: string): ToolRefusal =>
  new ToolRefusal(
    `No memory ${id} that you can reach, so nothing was done. If a search showed this id, a sleep or a person ` +
      'may have removed it since: a sleep takes out faded memories, copies and junk, and writes merged ones anew. ' +
      'Search for the words again: hippo_recall prints the ids. A person lists faded ones with `hippo dormant`. ' +
      'A memory of another project opens only from that project.',
  );

const copyLine = (id: string, { id: newest, copy }: Extract<WordsNow, { kind: 'held' }>): string =>
  newest === copy
    ? `${id} is gone: it was removed as a copy. ${copy} holds the words now.`
    : `${id} is gone: it was removed as a copy of ${copy}. Since then ${newest} replaced ${copy} with new words.`;

/** What to say of an id that names no memory in reach; `now` is where its words went, if hippo knows. */
function gone(id: string, now: WordsNow | null): ToolRefusal {
  if (now === null) return missing(id);
  if (now.kind === 'held') {
    return new ToolRefusal(`${copyLine(id, now)} Nothing was done: use the id that you mean.`);
  }
  const what =
    now.id === id
      ? `${id} was set aside`
      : `${id} was removed as a copy, and ${now.id}, which took its place, was set aside`;
  if (now.newer !== undefined) {
    return new ToolRefusal(
      `${what}. ${now.newer} replaced it with new words and stays. Nothing was done: use the id that you mean.`,
    );
  }
  const restore = `hippo dormant restore ${now.id}${now.inGlobal ? ' --global' : ''}`;
  return new ToolRefusal(
    `${what}, so recall does not show it and nothing was done. A person can bring it back: ${restore}`,
  );
}

function idOf({ args }: ToolCall): string {
  const id = stringArg(args, 'id', MAX_ID_LEN).trim();
  if (!id) throw new ToolRefusal('Required: id, the exact id of one memory.');
  return id;
}

/** The row a write by id may touch: in the caller's reach, and in the store that the write runs on. */
async function writable(call: ToolCall, ctx: Context, id: string): Promise<MemoryEntry> {
  const project = toolProject(call, false);
  const reached = await memoryInReach(ctx, id, project);
  if (reached === null) throw gone(id, await wordsNow(ctx, id, project));
  if (!reached.inGlobal) return reached.entry;
  throw new ToolRefusal(
    `Memory ${id} is in the global store, which every project reads, so nothing was changed. A person can ` +
      `change it with the hippo command in ${GLOBAL_STORE}.`,
  );
}

function rawRefusal(id: string): ToolRefusal {
  return new ToolRefusal(
    `${id} is a raw record, so nothing was deleted. A person can delete it for good, with a reason: ` +
      `hippo forget ${id} --archive --reason "<why>"`,
  );
}

// A pin says that a person wants the note kept, and a forget has no undo.
const pinnedRefusal = (id: string): ToolRefusal =>
  new ToolRefusal(
    `${id} is pinned, so nothing was deleted. A person can delete it for good: hippo forget ${id}`,
  );

/** A forget takes the chat's own copies of the note along, and hippo pins the rules it saves from a chat. */
async function assertNothingPinned(ctx: Context, entry: MemoryEntry): Promise<void> {
  // `forget` refuses a raw record by itself, and that answer names another command.
  if (entry.kind === 'raw') return;
  if (entry.pinned) throw pinnedRefusal(entry.id);
  const { copies } = await chatCopiesOf(ctx, entry);
  const pinned = copies.find((copy) => copy.pinned);
  if (pinned === undefined) return;
  throw new ToolRefusal(
    `${pinned.id} is pinned and holds the same words, so a forget of ${entry.id} would delete it too. Nothing ` +
      `was deleted. A person can delete both for good: hippo forget ${entry.id}`,
  );
}

const againLine = (entry: MemoryEntry): string =>
  leavesTombstone(entry)
    ? 'hippo cannot undo this, and it learned these words by itself, so it now refuses them. If it was a ' +
      'mistake, a person must run `hippo unreject` before the text can be saved again.'
    : 'hippo cannot undo this. If it was a mistake, save the text again with hippo_remember.';

export function runForgetTool(call: ToolCall): Promise<string> {
  const ctx = mcpApiContext(call.ctx);
  return refusing(async () => {
    const id = idOf(call);
    const entry = await writable(call, ctx, id);
    await assertNothingPinned(ctx, entry);
    const newer = await newerInReach(ctx, entry, toolProject(call, false));
    await notePrivateRead(ctx, [entry]);
    const report = await forget(ctx, id).catch((err) => {
      throw err instanceof RawAppendOnlyError ? rawRefusal(id) : err;
    });
    const text = shownText(entry);
    const lines = [
      `Forgot ${id}: ${framedText(entry.tags, truncateWithEllipsis(text, FORGOTTEN_TEXT_CHARS, '…'))}`,
      againLine(entry),
      text.length > FORGOTTEN_TEXT_CHARS && 'The text above is cut, and the rest is gone.',
      newer !== null && `It was an old version: ${newer} replaced it and stays.`,
      ...removalLines(report, GLOBAL_STORE),
      copyFailure(report, GLOBAL_STORE),
      await keepsTextLine(entry),
    ];
    return lines.filter(Boolean).join('\n');
  });
}

/** New words go to everyone who can read the old ones, so after a private read a person says yes first. */
async function assertReadersKnow(ctx: Context, row: MemoryEntry, answer: string): Promise<void> {
  const scope = row.scope ?? null;
  const onlyMine = scope !== null && scope === personalScopeOf(ctx.actor);
  if (!sharedStoreOf(ctx) || onlyMine || answer === 'open') return;
  const since = ctx.infra.clock().getTime() - DAY_MS;
  const home = isRestrictedScope(scope) ? scope : await admitOriginWrite(ctx, row.originProject);
  const { readAny, scopes } = await recentPrivateReads(ctx, since, home);
  if (!readAny && !(await askedPrivate(ctx, since))) return;
  const seen = scopes.length > 0 ? ` (${scopes.join(', ')})` : '';
  const readers = home === null ? 'Everyone who uses this store' : `Everyone in ${home}`;
  throw new ToolRefusal(
    `Not replaced. In the last 24 hours you may have seen restricted notes${seen}, or the person asked for ` +
      `privacy. ${readers} can read the new text of ${row.id}. Ask the person first. If they agree, send it ` +
      'again with scope: "open".',
  );
}

const replacedBefore = (id: string, newer: string | null): ToolRefusal =>
  new ToolRefusal(
    newer === null
      ? `${id} is history, and recall hides it, so nothing was replaced. Save the new text with hippo_remember.`
      : `${id} is already superseded by ${newer}, so nothing was replaced. Supersede that one instead.`,
  );

/** The api names the newer memory also when it is out of the caller's reach, so its refusal is put in other words. */
async function supersedeInReach(ctx: Context, row: MemoryEntry, content: string) {
  try {
    return await supersede(ctx, row.id, content);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    const [now] = await ctx.store.entriesByIds([row.id], ctx.tenantId);
    throw now !== undefined && isSuperseded(now) ? replacedBefore(row.id, null) : err;
  }
}

export function runSupersedeTool(call: ToolCall): Promise<string> {
  const ctx = mcpApiContext(call.ctx);
  return refusing(async () => {
    const id = idOf(call);
    const text = stringArg(call.args, 'text', MAX_CONTENT_LEN).trim();
    if (!text) throw new ToolRefusal('Required: text, the whole new text.');
    const row = await writable(call, ctx, id);
    const newer = await newerInReach(ctx, row, toolProject(call, false));
    if (newer !== null) throw replacedBefore(id, newer);
    await assertReadersKnow(ctx, row, stringArg(call.args, 'scope', MAX_ID_LEN));
    const { content, warnings } = vetSecrets(text);
    const done = await supersedeInReach(ctx, row, content);
    const lines = [
      done.quarantined
        ? `Replaced ${id}. An admin must review the new text, ${done.newId}, first (${done.quarantined.reason}).`
        : `Replaced ${id} by ${done.newId}. Recall now shows only ${done.newId}.`,
      `The old text stays on record under ${id}.`,
      row.leadIn && `Its lead-in stays above the new text: ${framedText(row.tags, row.leadIn)}`,
      ...warnings.map((warning) => `Warning: ${warning}`),
      ...removalLines(done, GLOBAL_STORE),
      copyFailure(done, GLOBAL_STORE, 'replaced'),
    ];
    return lines.filter(Boolean).join('\n');
  });
}

function band(strength: number): string {
  if (strength >= STRONG_FROM) return 'strong';
  return strength >= AT_RISK_BELOW ? 'fading' : 'at risk';
}

function inspectLines(m: OpenedMemory): string[] {
  const last = m.lastRetrieved === null ? '' : `, last ${m.lastRetrieved}`;
  return [
    `Memory ${m.id}${m.inGlobal ? ' (in the global store)' : ''}`,
    `Source: ${framedText(m.tags, m.source || 'none')}`,
    `Tags: ${framedText(m.tags, m.tags.join(', ') || 'none')}`,
    ...(m.originProject ? [`Project: ${m.originProject}`] : []),
    ...(m.scope ? [`Scope: ${m.scope}`] : []),
    `Created: ${m.created} (${m.ageDays.toFixed(1)} days ago)`,
    `Strength: ${m.strength.toFixed(2)} of 1 (${band(m.strength)})`,
    `Half-life: ${plural(m.halfLifeDays, 'day')}`,
    `Uses: ${m.retrievalCount}${last}`,
    `Outcomes: ${m.outcomes.good} good, ${m.outcomes.bad} bad`,
    `Layer: ${m.layer}, confidence: ${m.confidence}`,
    `Kept because ${m.keptBecause}.`,
    ...(m.leadIn ? [`Lead-in: ${framedText(m.tags, m.leadIn)}`] : []),
    '',
    framedText(m.tags, m.content),
  ];
}

export function runInspectTool(call: ToolCall): Promise<string> {
  const ctx = mcpApiContext(call.ctx);
  return refusing(async () => {
    const id = idOf(call);
    const project = toolProject(call, false);
    const asked = await openMemory(ctx, id, project);
    if (asked !== null) return inspectLines(asked).join('\n');
    const now = await wordsNow(ctx, id, project);
    if (now?.kind !== 'held') throw gone(id, now);
    const opened = await openMemory(ctx, now.id, project);
    if (opened === null) throw missing(id);
    return [copyLine(id, now), ...inspectLines(opened)].join('\n');
  });
}
