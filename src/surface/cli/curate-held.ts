// `hippo dormant` and `hippo quarantine`: list the dormant and quarantined memories, set aside from
// recall, that wait on one decision, and apply it.

import { framedText, inFrame, type UntrustedKind } from '../../domain/trust/instruction-detect.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import * as path from 'node:path';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import * as api from '../../api/index.js';
import { staleAdvice } from '../../api/auth/review-source.js';
import type { ContextWith } from '../../api/types.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { printError } from './output.js';
import { type CliFlags, type CommandContext, boolFlag, positiveIntFlag } from './flag-values.js';
import { READ_ONLY_REFUSAL } from '../../base/errors/read-only.js';
import { envReadOnly } from '../../base/util/env.js';
import { oneIdArg, resolveAuthRoot } from './shared.js';
import { type ListedQuarantineItem, listQuarantine, postQuarantine } from './client.js';
import type { ServerTarget } from './server-flag.js';
import { keysetPages } from '../../api/pages.js';
import { QUARANTINE_LIST_LIMIT } from '../../base/ports/store/quarantine.js';
import { errorMessage } from '../../base/util/log.js';
import { localDay } from '../../base/util/token-text.js';
import { CliExit, fail } from './exit.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import type { CommandStore } from '../render/refused-text.js';
import { globalStoreName, printAlsoRemoved } from './also-removed.js';

const DORMANT_PREVIEW_CHARS = 100;

const STRENGTH_DECIMALS = 3;

/** `hippo dormant [list|restore <id>|forget <id>]`: dormant memories are what sleep keeps
 * instead of deleting (on by default; `"dormant": { "enabled": false }` in .hippo/config.json
 * deletes instead). */
export async function handleDormant({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const root = resolveAuthRoot(hippoRoot, flags);
  const ctx = cliApiContext(root, tenantId);
  const sub = args[0];

  if (sub === 'restore' || sub === 'forget') {
    await changeDormant(ctx, sub, oneIdArg(args.slice(1)).trim());
    return;
  }

  const queryArgs = sub === 'list' ? args.slice(1) : args;
  const limit = positiveIntFlag(flags, 'limit');
  const rows = await api.dormantList(ctx, {
    query: queryArgs.join(' '),
    limit,
  });

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ dormant: rows }, null, 2));
    return;
  }
  printDormantRows(rows, queryArgs.length > 0, ctx);
}

async function changeDormant(
  ctx: ContextWith<'dormant'>,
  sub: 'restore' | 'forget',
  id: string,
): Promise<void> {
  if (!id) {
    fail(`Usage: hippo dormant ${sub} <id>`);
  }
  let report: api.RemovalReport = {};
  try {
    if (sub === 'restore') {
      const { supersededBy } = await api.dormantRestore(ctx, id);
      console.log(
        supersededBy
          ? `Restored ${id}, but ${supersededBy} replaced it, so recall still hides it.`
          : `Restored ${id} to active memory.`,
      );
    } else {
      report = await api.dormantForget(ctx, id);
      console.log(`Forgot dormant memory ${id} permanently.`);
    }
  } catch (err) {
    if (err instanceof RejectedValueError) {
      printError(
        `Cannot restore ${id}: its value was rejected (${err.reason ?? 'no reason given'}). ` +
          'Run `hippo unreject` first to allow it.',
      );
    } else {
      printError(`Could not ${sub} ${id}: ${errorMessage(err)}`);
    }
    throw new CliExit(1);
  }
  printAlsoRemoved(report);
}

function printDormantRows(
  rows: Awaited<ReturnType<typeof api.dormantList>>,
  hasQuery: boolean,
  { hippoRoot: root, config }: CliContext,
): void {
  if (rows.length === 0) {
    console.log(hasQuery ? 'No dormant memories match.' : 'No dormant memories.');
    if (!config.dormant.enabled) {
      console.log(
        'Sleep deletes faded memories. To keep them dormant instead, set "dormant": { "enabled": true } in ' +
          `${path.join(root, 'config.json')}.`,
      );
    }
    return;
  }

  console.log(
    `${rows.length} dormant memor${rows.length === 1 ? 'y' : 'ies'}${hasQuery ? ' matching' : ''} (newest first):\n`,
  );
  for (const row of rows) {
    const preview = truncateWithEllipsis(row.content, DORMANT_PREVIEW_CHARS);
    console.log(`--- ${row.id}`);
    console.log(`    ${framedText(row.tags, preview)}`);
    console.log(
      `    Dormant since ${localDay(row.dormantAt)} ` +
        `(${row.reason}, strength ${row.strength.toFixed(STRENGTH_DECIMALS)})` +
        `${row.tags.length > 0 ? `  tags: ${framedText(row.tags, row.tags.join(', '))}` : ''}`,
    );
    console.log('');
  }
  console.log(
    'Bring one back: hippo dormant restore <id>   Delete for good: hippo dormant forget <id>',
  );
}

/** The review verbs, run on a local store or by a team server; the texts are printed one way. */
interface ReviewQueue {
  list(status: 'pending' | 'all'): Promise<ListedQuarantineItem[]>;
  approve(id: string): ReturnType<typeof api.quarantineApprove>;
  reject(id: string): ReturnType<typeof api.quarantineReject>;
  edit(id: string, text: string): ReturnType<typeof api.quarantineEdit>;
  merge(id: string, into: string, text: string): ReturnType<typeof api.quarantineMerge>;
}

function localQueue(ctx: ContextWith<'quarantine'>): ReviewQueue {
  return {
    list: (status) => everyHeld(ctx, status),
    approve: (id) => api.quarantineApprove(ctx, id),
    reject: (id) => api.quarantineReject(ctx, id),
    edit: (id, text) => api.quarantineEdit(ctx, id, text),
    merge: (id, into, text) => api.quarantineMerge(ctx, id, into, text),
  };
}

function serverQueue(server: ServerTarget): ReviewQueue {
  return {
    list: (status) => listQuarantine(server.url, server.apiKey, status),
    approve: (id) => postQuarantine(server, id, 'approve'),
    reject: (id) => postQuarantine(server, id, 'reject'),
    edit: (id, content) => postQuarantine(server, id, 'edit', { content }),
    merge: (id, into, content) => postQuarantine(server, id, 'merge', { into, content }),
  };
}

const WRITE_SUBS: ReadonlySet<string> = new Set(['approve', 'reject', 'edit', 'merge']);

/** The `--server` target; a read-only caller sends it no write. */
async function serverOf(flags: CliFlags, sub = ''): Promise<ServerTarget | undefined> {
  if (flags['server'] === undefined) return undefined;
  // Loaded only with the flag, so the other calls of these verbs load no module more.
  const server = (await import('./server-flag.js')).serverFlag(flags);
  if (envReadOnly() && WRITE_SUBS.has(sub)) fail(READ_ONLY_REFUSAL);
  return server;
}

async function everyHeld(
  ctx: ContextWith<'quarantine'>,
  status: 'pending' | 'all',
): Promise<ListedQuarantineItem[]> {
  const pages = keysetPages(async (after) => {
    const rows = await api.quarantineList(ctx, { status, fullText: true, after });
    const last = rows.length < QUARANTINE_LIST_LIMIT ? undefined : rows.at(-1);
    return { rows, next: last ? { key: last.quarantinedAt, id: last.id } : null };
  });
  const all: ListedQuarantineItem[] = [];
  for await (const page of pages) all.push(...page.rows);
  return all;
}

/** `hippo quarantine [list] [--all] [--json] [--global | --server <url>]`, `quarantine approve <id> [<id> ...]`,
 * `quarantine edit <id> "<text>"`, `quarantine merge <id> <into> "<text>"`, `quarantine reject <id> [<id> ...]`,
 * `quarantine unscreened [--json] [--global]`
 * (poisoning defence). */
export async function handleQuarantine(command: CommandContext): Promise<void> {
  const { hippoRoot, tenantId, args, flags } = command;
  const sub = args[0];
  if (sub === 'unscreened') {
    return (await import('./unscreened.js')).handleUnscreened(command);
  }
  // Read first: a server admin can have no local store for resolveAuthRoot to find.
  const server = await serverOf(flags, sub);
  const queue = server
    ? serverQueue(server)
    : localQueue(cliApiContext(resolveAuthRoot(hippoRoot, flags), tenantId));
  const at = { remote: server !== undefined, global: boolFlag(flags, 'global') };

  if (sub === 'approve' || sub === 'reject') {
    const ids = args
      .slice(1)
      .map((id) => id.trim())
      .filter(Boolean);
    await decideQuarantined(queue, sub, ids, at);
    return;
  }
  if (sub === 'edit') {
    await editHeld(queue, (args[1] ?? '').trim(), args.slice(2).join(' ').trim());
    return;
  }
  if (sub === 'merge') {
    const [, id = '', into = '', ...words] = args;
    await mergeHeld(queue, id.trim(), into.trim(), words.join(' ').trim());
    return;
  }

  const status = boolFlag(flags, 'all') ? 'all' : 'pending';
  const rows = await queue.list(status);

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ quarantine: rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(status === 'all' ? 'No quarantined memories.' : 'No memories pending review.');
    return;
  }
  printQuarantineRows(rows, at);
}

/** True when a copy could not go: the other ids still get their decision, so this ends nothing. */
function printCopies(report: api.RemovalReport, fate: 'replaced' | 'rejected'): boolean {
  for (const line of removalLines(report, globalStoreName())) console.log(line);
  const failure = copyFailure(report, globalStoreName(), fate);
  if (failure !== undefined) printError(failure);
  return failure !== undefined;
}

async function decideQuarantined(
  queue: ReviewQueue,
  sub: 'approve' | 'reject',
  ids: readonly string[],
  store: CommandStore,
): Promise<void> {
  if (ids.length === 0) {
    fail(`Usage: hippo quarantine ${sub} <id> [<id> ...]`);
  }
  // Loaded here, so a list and `hippo dormant` load no module more.
  const { otherHoldersLine, refusedTextLine } = await import('../render/refused-text.js');
  let failed = false;
  let others: string | undefined;
  for (const id of ids) {
    try {
      if (sub === 'approve') {
        const { promotedTo: to, ...report } = await queue.approve(id);
        console.log(
          `Approved ${id}: ${to ? `live for ${oneLine(to)}` : 'restored to its original scope'}.`,
        );
        failed = printCopies(report, 'replaced') || failed;
      } else {
        const { mark, ...report } = await queue.reject(id);
        console.log(`Rejected ${id}: stays quarantined.`);
        if (mark) {
          console.log(`  ${oneLine(refusedTextLine(mark, store))}`);
          others ??= otherHoldersLine(mark, store);
        }
        failed = printCopies(report, 'rejected') || failed;
      }
    } catch (err) {
      printError(`Could not ${sub} ${id}: ${errorMessage(err)}`);
      failed = true;
    }
  }
  if (others) console.log(oneLine(others));
  if (failed) throw new CliExit(1);
}

async function editHeld(queue: ReviewQueue, id: string, text: string): Promise<void> {
  if (!id || !text) {
    fail('Usage: hippo quarantine edit <id> "<text>"');
  }
  let report: api.RemovalReport = {};
  try {
    const done = await queue.edit(id, text);
    report = done;
    console.log(`Edited ${id}: approved as ${done.newId} under its original scope.`);
    if (done.keptLeadIn) {
      console.log(`Kept lead-in: ${inFrame(done.keptUntrusted, done.keptLeadIn)}`);
    }
    for (const w of done.warnings ?? []) console.error(`warning: ${w}`);
  } catch (err) {
    fail(`Could not edit ${id}: ${errorMessage(err)}`);
  }
  printAlsoRemoved(report, 'replaced');
}

async function mergeHeld(
  queue: ReviewQueue,
  id: string,
  into: string,
  text: string,
): Promise<void> {
  if (!id || !into || !text) {
    fail('Usage: hippo quarantine merge <id> <into> "<text>"');
  }
  let report: api.RemovalReport = {};
  try {
    const done = await queue.merge(id, into, text);
    report = done;
    console.log(`Merged ${id} into ${into}: approved as ${done.newId}.`);
    if (done.droppedLeadIn) {
      const leadIn = inFrame(done.droppedUntrusted, done.droppedLeadIn);
      console.log(`Dropped lead-in of ${into}: ${leadIn}`);
    }
    for (const w of done.warnings ?? []) console.error(`warning: ${w}`);
  } catch (err) {
    fail(`Could not merge ${id}: ${errorMessage(err)}`);
  }
  printAlsoRemoved(report, 'replaced');
}

/** Drops each control character but tab and line breaks, before framing, so none splits an escape. */
const printable = (text: string): string => text.replace(/(?![\t\n\r])\p{Cc}/gu, '');

/** A name on one line: no control, format or line-break character, so none hides or starts text. */
const oneLine = (name: string): string => name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '');

/** Every line indented, so none reads as a new item. */
const indented = (text: string): string => `    ${text.split(/\r\n?|\n/).join('\n    ')}`;

/** The whole text, else the preview an older server sends, marked when it may be cut. */
function printHeld(whole: string | undefined, preview: string, untrusted?: UntrustedKind): void {
  console.log(indented(inFrame(untrusted, printable(whole ?? preview))));
  // The list route cuts a preview at this length.
  if (whole === undefined && preview.length === 200) console.log('    cut at 200 characters');
}

function whyHeld({ source, reason, originalScope }: ListedQuarantineItem): string {
  if (!source) return `${reason}, original scope ${originalScope ?? '(none)'}`;
  const from = source.project ? `project ${source.project}` : 'no project';
  const at = source.scope ? `, scope ${source.scope}` : '';
  return oneLine(`from ${from}${at}, to ${originalScope ?? 'company'}, asked by ${source.askedBy}`);
}

function printQuarantineRows(
  rows: readonly ListedQuarantineItem[],
  { remote, global }: CommandStore,
): void {
  console.log(
    `${rows.length} quarantined memor${rows.length === 1 ? 'y' : 'ies'} (newest first):\n`,
  );
  for (const row of rows) {
    const status = row.status === 'pending' ? 'pending review' : row.status;
    const kind = !row.kind || row.kind === 'instruction' ? '' : ` ${row.kind}`;
    console.log(`--- ${row.id} [${status}]${kind}`);
    const leadIn = row.leadIn ?? row.leadInPreview;
    if (leadIn) printHeld(row.leadIn, leadIn, row.untrusted);
    if (row.contentPreview) printHeld(row.content, row.contentPreview, row.untrusted);
    else printHeld(row.content, 'This text belongs to one person.');
    console.log(`    ${whyHeld(row)}, quarantined ${localDay(row.quarantinedAt)}`);
    if (row.sourceChanged) {
      // `hippo forget` works neither on a server nor with --global, so both get the first step only.
      const again =
        remote || global || row.kind === 'promotion'
          ? ''
          : `, or run hippo forget ${row.id} so that sleep proposes it again`;
      console.log(`    source changed: ${staleAdvice(row.kind ?? 'instruction')}${again}`);
    }
    console.log('');
  }
  if (remote) return;
  console.log(
    'Approve: hippo quarantine approve <id> [<id> ...]   Reject: hippo quarantine reject <id> [<id> ...]   ' +
      'Edit: hippo quarantine edit <id> "<text>"   Merge: hippo quarantine merge <id> <into> "<text>"',
  );
}
