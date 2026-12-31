// The lines `hippo inspect` and `hippo explain` print for a retired note; both load it lazily.
import { recallProjectFor } from '../../api/context/context-project.js';
import {
  goneMemory,
  retirementsOf,
  type GoneMemory,
  type RetiredAct,
} from '../../api/memories/retirement.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import { isInitialized } from '../../host/project-identity.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { workingFolder } from './shared.js';

const NONE = 'not recorded';

/** The project a read from this folder keeps to, by the rule of recall. */
const projectOf = (ctx: CliContext, crossProject = false) =>
  recallProjectFor(ctx, ctx.infra.machine.projectIdentity(workingFolder(ctx)), crossProject);

const when = (at: string | null): string =>
  at ? `${at.slice(0, 10)} (${at.slice(11, 19)} UTC)` : NONE;

function inspectBlock(act: RetiredAct, link: string | null): string[] {
  // A reader of this note gets its own link, also when the row it names is not theirs to read.
  const id = act.replacedBy ?? (act.link ? link : null);
  const hides = id === link ? ' (recall hides this memory)' : '';
  return [
    `Retired on:       ${when(act.at)}`,
    `Retired by:       ${act.by ?? NONE}`,
    `Replaced by:      ${id ? `${id}${hides}` : (act.noId ?? NONE)}`,
    `Why:              ${act.why ?? NONE}`,
  ];
}

/** `inspect`'s lines for each act that retired `entry`; none for a note with nothing to tell. */
export async function retiredLines(ctx: CliContext, entry: MemoryEntry): Promise<string[]> {
  const found = await retirementsOf(ctx, [entry], projectOf(ctx));
  return (found.get(entry.id) ?? []).flatMap((act) => inspectBlock(act, entry.supersededBy));
}

function textLine({ hidden, sameAs }: GoneMemory): string {
  if (hidden) return `Text:             hidden: it was ${hidden} at its source`;
  if (sameAs) return `Text:             the same as ${sameAs.id}, apart from spacing`;
  return `Text:             ${NONE}`;
}

/** Prints what is on record of a note whose row is gone, from the project store or else the global
 * one; false when neither may tell. */
export async function printGoneMemory(local: CliContext, id: string): Promise<boolean> {
  let ctx = local;
  let gone = await goneMemory(ctx, id, projectOf(ctx));
  if (!gone && isInitialized(cliGlobalRoot())) {
    ctx = cliApiContext(cliGlobalRoot(), local.tenantId);
    gone = await goneMemory(ctx, id, projectOf(ctx));
    if (gone) console.log(`Store:  global (${ctx.hippoRoot})`);
  }
  if (!gone) return false;
  const head = [`Memory: ${id}`, '-'.repeat(27)];
  console.log([...head, ...inspectBlock(gone.act, null), textLine(gone)].join('\n'));
  if (gone.sameAs) {
    console.log(['', 'Content:', '-'.repeat(40)].join('\n'));
    console.log(framedText(gone.sameAs.tags, shownText(gone.sameAs)));
  }
  return true;
}

/** One result's retired facts as `explain` prints them, in text and in `--json`. */
export interface RetiredShown {
  readonly lines: readonly string[];
  readonly json: readonly Pick<RetiredAct, 'at' | 'by' | 'why' | 'replacedBy'>[];
}

function explainShown(acts: readonly RetiredAct[]): RetiredShown {
  const lines = acts.flatMap((act) => {
    const day = act.at?.slice(0, 10) ?? NONE;
    const id = act.replacedBy ?? act.noId ?? NONE;
    return [
      `    retired:   ${day} by ${act.by ?? NONE}; replaced by: ${id}`,
      `    why:       ${act.why ?? NONE}`,
    ];
  });
  const json = acts.map(({ at, by, why, replacedBy }) => ({ at, by, why, replacedBy }));
  return { lines, json };
}

interface ExplainSides {
  readonly isGlobal: (result: SearchResult) => boolean;
  readonly globalRoot: string;
  readonly crossProject: boolean;
}

/** What retired each result, by id; each store is asked for its own rows. */
export async function explainRetirements(
  ctx: CliContext,
  results: readonly SearchResult[],
  { isGlobal, globalRoot, crossProject }: ExplainSides,
): Promise<ReadonlyMap<string, RetiredShown>> {
  const ask = (store: CliContext, rows: readonly SearchResult[]) =>
    retirementsOf(
      store,
      rows.map((r) => r.entry),
      projectOf(store, crossProject),
    );
  const found = [
    ...(await ask(
      ctx,
      results.filter((r) => !isGlobal(r)),
    )),
  ];
  const shared = results.filter(isGlobal);
  if (shared.length > 0) {
    found.push(...(await ask(cliApiContext(globalRoot, ctx.tenantId), shared)));
  }
  return new Map(found.map(([id, acts]) => [id, explainShown(acts)]));
}
