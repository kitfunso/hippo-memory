// The status, list, id and not-found paths the typed-object verbs (process, policy, skill, brief,
// note, decide, incident, predict) share.

import { parseListLimit, parsePositiveId, stringFlag, type CliFlags } from './flag-values.js';
import { fail } from './exit.js';
import { oneIdArg } from './shared.js';
import type { RemovalReport } from '../../api/index.js';
import type { MemoryId } from '../../base/memory/memory-id.js';

/** The member of `states` named by `status`, or exit 1 with the message that lists every allowed
 * value. */
export function requireStatus<S extends string>(status: string, states: ReadonlySet<S>): S {
  const found = [...states].find((s) => s === status);
  if (found === undefined) {
    fail(`Invalid --status: "${status}". Must be one of: ${[...states, 'all'].join(' | ')}.`);
  }
  return found;
}

/** `--status` checked against the kind's states; undefined when absent or `all`. */
export function statusFilter<S extends string>(
  flags: CliFlags,
  states: ReadonlySet<S>,
): S | undefined {
  const status = stringFlag(flags, 'status')?.trim() ?? 'all';
  return status === 'all' ? undefined : requireStatus(status, states);
}

export interface ObjectListSpec<O, S extends string> {
  readonly plural: string;
  readonly states: ReadonlySet<S>;
  readonly load: (opts: { status?: S; limit: number }) => Promise<readonly O[]>;
  readonly printRow: (o: O) => void;
}

/** Prints the newest `limit` rows and whether more exist, by loading one row past them; false when
 * there is none. */
export async function printFound<O>(
  plural: string,
  limit: number,
  load: (limit: number) => Promise<readonly O[]>,
  printRow: (o: O) => void,
): Promise<boolean> {
  const loaded = await load(limit + 1);
  const more = loaded.length > limit ? ' (newest first; more exist, raise --limit)' : '';
  const shown = loaded.slice(0, limit);
  if (shown.length === 0) return false;
  console.log(`Found ${shown.length} ${plural}${more}:\n`);
  for (const o of shown) printRow(o);
  return true;
}

export async function listObjectsVerb<O, S extends string>(
  flags: CliFlags,
  spec: ObjectListSpec<O, S>,
): Promise<void> {
  const limit = parseListLimit(flags);
  const status = statusFilter(flags, spec.states);
  const load = (max: number) =>
    spec.load(status === undefined ? { limit: max } : { status, limit: max });
  if (!(await printFound(spec.plural, limit, load, spec.printRow))) {
    console.log(`No ${spec.plural}.`);
  }
}

/** The `<id>` after the subcommand; prints `usage` and exits 1 when it is missing. */
export function idArgOrExit(args: string[], usage: string, label: string): number {
  const idRaw = oneIdArg(args.slice(1));
  if (!idRaw) {
    fail(usage);
  }
  return parsePositiveId(idRaw, label);
}

export function foundOrExit<O>(found: O | null | undefined, noun: string, id: number): O {
  if (!found) {
    fail(`${noun} ${id} not found.`);
  }
  return found;
}

/** How a kind is named in usage lines (`cmd`), in messages (`noun`) and in the invalid-id error
 * (`idLabel`). */
export interface ObjectNames {
  readonly cmd: string;
  readonly noun: string;
  readonly idLabel: string;
}

/** `hippo <cmd> close <id>` for a kind whose close call returns the closed row. */
export async function closeObjectVerb(
  args: string[],
  names: ObjectNames,
  close: (id: number) => Promise<{ id: number } & RemovalReport>,
): Promise<void> {
  const id = idArgOrExit(args, `Usage: hippo ${names.cmd} close <id>`, names.idLabel);
  const closed = await close(id);
  console.log(`${names.noun} #${closed.id} closed.`);
  const { printAlsoRemoved } = await import('./also-removed.js');
  printAlsoRemoved(closed, 'out of date');
}

interface LifecycleTail {
  readonly changeSummary?: string | null;
  readonly supersededBy: number | null;
  readonly supersededAt?: string | null;
  readonly closedAt?: string | null;
  readonly memoryId?: MemoryId | null;
  readonly createdAt: string;
}

/** The detail lines every `get` ends with. */
export function printLifecycleTail(o: LifecycleTail): void {
  if (o.changeSummary) console.log(`  change_summary: ${o.changeSummary}`);
  if (o.supersededBy !== null) console.log(`  superseded_by: #${o.supersededBy}`);
  if (o.supersededAt) console.log(`  superseded_at: ${o.supersededAt}`);
  if (o.closedAt) console.log(`  closed_at: ${o.closedAt}`);
  if (o.memoryId) console.log(`  memory: ${o.memoryId}`);
  console.log(`  created: ${o.createdAt}`);
}
