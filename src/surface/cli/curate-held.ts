// `hippo dormant` and `hippo quarantine`: list the dormant and quarantined memories, set aside from
// recall, that wait on one decision, and apply it.

import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import * as path from 'node:path';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import * as api from '../../api/index.js';
import { staleAdvice } from '../../api/auth/review-source.js';
import type { ContextWith } from '../../api/types.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { printError } from './output.js';
import { type CommandContext, boolFlag, parseCountFlag } from './flag-values.js';
import { resolveAuthRoot } from './shared.js';
import { errorMessage } from '../../base/util/log.js';
import { DATE_PREFIX_CHARS } from '../../base/util/token-text.js';
import { CliExit, fail } from './exit.js';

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
    await changeDormant(ctx, sub, (args[1] ?? '').trim());
    return;
  }

  const queryArgs = sub === 'list' ? args.slice(1) : args;
  const limit = parseCountFlag(flags, 'limit');
  const rows = await api.dormantList(ctx, {
    query: queryArgs.join(' '),
    limit: limit > 0 ? limit : undefined,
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
  try {
    if (sub === 'restore') {
      await api.dormantRestore(ctx, id);
      console.log(`Restored ${id} to active memory.`);
    } else {
      await api.dormantForget(ctx, id);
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
    console.log(`    ${preview}`);
    console.log(
      `    Dormant since ${row.dormantAt.slice(0, DATE_PREFIX_CHARS)} ` +
        `(${row.reason}, strength ${row.strength.toFixed(STRENGTH_DECIMALS)})` +
        `${row.tags.length > 0 ? `  tags: ${row.tags.join(', ')}` : ''}`,
    );
    console.log('');
  }
  console.log(
    'Bring one back: hippo dormant restore <id>   Delete for good: hippo dormant forget <id>',
  );
}

/** `hippo quarantine [list] [--all] [--json] [--global]`, `quarantine approve <id>`, `quarantine
 * edit <id> "<text>"`, `quarantine merge <id> <into> "<text>"`, `quarantine reject <id>`
 * (poisoning defence). */
export async function handleQuarantine({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const root = resolveAuthRoot(hippoRoot, flags);
  const ctx = cliApiContext(root, tenantId);
  const sub = args[0];

  if (sub === 'approve' || sub === 'reject') {
    await decideQuarantined(ctx, sub, (args[1] ?? '').trim());
    return;
  }
  if (sub === 'edit') {
    await editHeld(ctx, (args[1] ?? '').trim(), args.slice(2).join(' ').trim());
    return;
  }
  if (sub === 'merge') {
    const [, id = '', into = '', ...words] = args;
    await mergeHeld(ctx, id.trim(), into.trim(), words.join(' ').trim());
    return;
  }

  const status = boolFlag(flags, 'all') ? 'all' : 'pending';
  const rows = await api.quarantineList(ctx, { status, fullText: true });

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ quarantine: rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(status === 'all' ? 'No quarantined memories.' : 'No memories pending review.');
    return;
  }
  printQuarantineRows(rows, boolFlag(flags, 'global'));
}

async function decideQuarantined(
  ctx: ContextWith<'quarantine'>,
  sub: 'approve' | 'reject',
  id: string,
): Promise<void> {
  if (!id) {
    fail(`Usage: hippo quarantine ${sub} <id>`);
  }
  try {
    if (sub === 'approve') {
      await api.quarantineApprove(ctx, id);
      console.log(`Approved ${id}: restored to its original scope.`);
    } else {
      await api.quarantineReject(ctx, id);
      console.log(`Rejected ${id}: stays quarantined.`);
    }
  } catch (err) {
    fail(`Could not ${sub} ${id}: ${errorMessage(err)}`);
  }
}

async function editHeld(ctx: ContextWith<'quarantine'>, id: string, text: string): Promise<void> {
  if (!id || !text) {
    fail('Usage: hippo quarantine edit <id> "<text>"');
  }
  try {
    const done = await api.quarantineEdit(ctx, id, text);
    console.log(`Edited ${id}: approved as ${done.newId} under its original scope.`);
    if (done.keptLeadIn) console.log(`Kept lead-in: ${done.keptLeadIn}`);
    for (const w of done.warnings ?? []) console.error(`warning: ${w}`);
  } catch (err) {
    fail(`Could not edit ${id}: ${errorMessage(err)}`);
  }
}

async function mergeHeld(
  ctx: ContextWith<'quarantine'>,
  id: string,
  into: string,
  text: string,
): Promise<void> {
  if (!id || !into || !text) {
    fail('Usage: hippo quarantine merge <id> <into> "<text>"');
  }
  try {
    const done = await api.quarantineMerge(ctx, id, into, text);
    console.log(`Merged ${id} into ${into}: approved as ${done.newId}.`);
    if (done.droppedLeadIn) console.log(`Dropped lead-in of ${into}: ${done.droppedLeadIn}`);
    for (const w of done.warnings ?? []) console.error(`warning: ${w}`);
  } catch (err) {
    fail(`Could not merge ${id}: ${errorMessage(err)}`);
  }
}

/** Every line indented, so none reads as a new item; no control character but tab is printed. */
const indented = (text: string): string =>
  `    ${text.split(/\r\n?|\n/).join('\n    ')}`.replace(/(?![\t\n])\p{Cc}/gu, '');

function printQuarantineRows(
  rows: Awaited<ReturnType<typeof api.quarantineList>>,
  global: boolean,
): void {
  console.log(
    `${rows.length} quarantined memor${rows.length === 1 ? 'y' : 'ies'} (newest first):\n`,
  );
  for (const row of rows) {
    const status = row.status === 'pending' ? 'pending review' : row.status;
    const kind = row.kind === 'instruction' ? '' : ` ${row.kind}`;
    console.log(`--- ${row.id} [${status}]${kind}`);
    if (row.leadIn) console.log(indented(row.leadIn));
    console.log(indented(row.content ?? 'This text belongs to one person.'));
    console.log(
      `    ${row.reason}, original scope ${row.originalScope ?? '(none)'}, ` +
        `quarantined ${row.quarantinedAt.slice(0, DATE_PREFIX_CHARS)}`,
    );
    if (row.sourceChanged) {
      // `hippo forget` has no --global, so the global store gets the first step only.
      const again = global ? '' : `, or run hippo forget ${row.id} so that sleep proposes it again`;
      console.log(`    source changed: ${staleAdvice(row.kind)}${again}`);
    }
    console.log('');
  }
  console.log(
    'Approve: hippo quarantine approve <id>   Reject: hippo quarantine reject <id>   ' +
      'Edit: hippo quarantine edit <id> "<text>"   Merge: hippo quarantine merge <id> <into> "<text>"',
  );
}
