// The `dlq list` and `dlq replay <id> [--force]` verbs both connector CLIs share.

import type { ReplayResult } from '../connectors/dlq.js';
import { type CliFlags, boolFlag } from './flag-values.js';
import { fail } from './exit.js';
import { printError } from './output.js';
import { DEFAULT_LIST_LIMIT } from '../../base/util/limits.js';

/** Prints the newest rows with the replays each one had, and says when older ones are left out. */
export async function printDlqRows<
  T extends { readonly retryCount: number; readonly retriedAt: string | null },
>(load: (limit: number) => Promise<T[]>, line: (row: T) => string): Promise<void> {
  const rows = await load(DEFAULT_LIST_LIMIT + 1);
  if (rows.length === 0) console.log('no entries');
  for (const row of rows.slice(-DEFAULT_LIST_LIMIT)) {
    const replays = row.retryCount > 0 ? `\treplayed ${row.retryCount}x, ${row.retriedAt}` : '';
    console.log(line(row) + replays);
  }
  if (rows.length > DEFAULT_LIST_LIMIT) {
    printError(`Only the newest ${DEFAULT_LIST_LIMIT} entries are shown; older ones exist.`);
  }
}

export async function runDlqReplay(
  connector: 'github' | 'slack',
  idArg: string | undefined,
  flags: CliFlags,
  replay: (id: number, force: boolean) => Promise<ReplayResult>,
): Promise<void> {
  if (!idArg) fail(`Usage: hippo ${connector} dlq replay <id> [--force]`);
  const id = Number(idArg);
  if (!Number.isInteger(id) || id < 1) fail(`replay: invalid id ${idArg}`);
  const result = await replay(id, boolFlag(flags, 'force'));
  if (!result.ok) {
    const reason = result.reason ? ` reason=${result.reason}` : '';
    fail(`replay failed: status=${result.status} retry_count=${result.retryCount}${reason}`);
  }
  console.log(
    `replay ok: status=${result.status} memory_id=${result.memoryId ?? '(none)'} retry_count=${result.retryCount}`,
  );
}
