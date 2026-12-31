// The lines `hippo inspect` prints for a retired note; it loads them lazily.
import { recallProjectFor } from '../../api/context/context-project.js';
import { goneMemory, retirementOf, type RetiredAct } from '../../api/memories/retirement.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isInitialized } from '../../host/project-identity.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { workingFolder } from './shared.js';

const NONE = 'not recorded';

/** The project a read from this folder keeps to, by the rule of recall. */
const projectOf = (ctx: CliContext) =>
  recallProjectFor(ctx, ctx.infra.machine.projectIdentity(workingFolder(ctx)), false);

const when = (at: string | null): string =>
  at ? `${at.slice(0, 10)} (${at.slice(11, 19)} UTC)` : NONE;

const replacedLine = (id: string, link: string | null): string =>
  `Replaced by:      ${id}${id === link ? ' (recall hides this memory)' : ''}`;

const actLines = (act: RetiredAct, link: string | null): string[] => [
  `Retired on:       ${when(act.at)}`,
  `Retired by:       ${act.by ?? NONE}`,
  act.replacedBy ? replacedLine(act.replacedBy, link) : `Replaced by:      ${act.noId ?? NONE}`,
  `Why:              ${act.why ?? NONE}`,
];

/** `inspect`'s lines for each act that retired `entry`; none for a note that nothing retired. */
export async function retiredLines(ctx: CliContext, entry: MemoryEntry): Promise<string[]> {
  const link = entry.supersededBy;
  const acts = await retirementOf(ctx, entry, projectOf(ctx));
  // A reader who may not be told the rest still gets the row's own link.
  if (acts.length === 0 && link) return [replacedLine(link, link)];
  return acts.flatMap((act) => actLines(act, link));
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
  const text = gone.hidden ? `hidden: it was ${gone.hidden} at its source` : NONE;
  const head = [`Memory: ${id}`, '-'.repeat(27)];
  console.log([...head, ...actLines(gone.act, null), `Text:             ${text}`].join('\n'));
  return true;
}
