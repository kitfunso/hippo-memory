// The shape of one row of the verb table, and the helper that builds it with a type-checked lazy
// import.

import type { CliFlags, CommandContext } from './flag-values.js';
import type { VerbFlags } from './flags.js';
import type { OptionalGroup } from '../../base/ports/store.js';

type Handler = (ctx: CommandContext) => void | Promise<void>;

/** A verb that honours --dry-run in one form only, where every other form writes for real. */
export interface DryRunForm {
  /** Printed after `hippo <verb>` in the refusal, so an alias names itself. */
  readonly form: string;
  readonly honoured: (args: readonly string[], flags: CliFlags) => boolean;
}

/** What a verb declares; its key in the table is its name, and the table's order is the help
 * listing's. */
export interface VerbRow {
  /** The flags this verb reads; any other flag still parses, and the verb says it ignores it. */
  readonly flags: VerbFlags;
  /** Word limit by --flag, then by first word (included in the count), then by '' for every other
   * form; a form with no limit checks its own words. */
  readonly words?: Readonly<Record<string, number>>;
  /** By form, as in `words`: the only options of a form that changes many notes at once. Another
   * option or a blank value stops it; unset, a blank value stops each form of a destructive verb. */
  readonly strictFor?: Readonly<Record<string, readonly string[]>>;
  /** Flags an earlier release took, each with what to do instead: typing one stops the run and
   * names the removal. */
  readonly removedFlags?: Readonly<Record<string, string>>;
  /** Help blocks, each opening with a newline so the full listing is their concatenation. */
  readonly usage?: readonly string[];
  /** Help blocks the full listing prints after every verb's own; `hippo <verb> --help` prints
   * them last. */
  readonly listedLast?: readonly string[];
  readonly aliases?: readonly string[];
  /** The optional store groups the verb reaches; on a store without one it refuses before it
   * opens anything. */
  readonly needs?: readonly OptionalGroup[];
  /** Runs on a session of its own, opening each store once; set on api-backed verbs, as hook
   * verbs open their own. */
  readonly scoped?: true;
  /** Routine verbs after which a previously installed codex wrapper is repaired (never
   * first-installed). */
  readonly repairsCodexWrapper?: true;
  /** Deletes or hides memories: an unknown flag stops the run instead of being ignored. */
  readonly destructive?: true;
  /** Unset: --dry-run is honoured exactly when the verb declares it; `false` refuses it even so. */
  readonly dryRun?: false | DryRunForm;
  /** Under HIPPO_READ_ONLY=1, 'refuse' exits 1 and 'skip' exits 0 before the verb opens anything. */
  readonly readOnly?: 'refuse' | 'skip';
}

export interface VerbSpec extends VerbRow {
  readonly run: (ctx: CommandContext) => Promise<void>;
}

/** A row whose module loads on its first run; `handler` must be an export of that module taking
 * a CommandContext. */
export function verb<K extends string, M extends Readonly<Record<K, Handler>>>(
  load: () => Promise<M>,
  handler: K,
  row: VerbRow,
): VerbSpec {
  return {
    ...row,
    run: async (ctx) => {
      await (await load())[handler](ctx);
    },
  };
}
