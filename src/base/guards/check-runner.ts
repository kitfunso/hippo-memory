// Runs checks under hard time limits. A pattern is data: no code of its writer ever runs, but one
// can take for ever, and only vm can stop a regular expression in this process.
import { wallMs } from '../util/deadline.js';
import {
  findBreak,
  turnTexts,
  type CheckForm,
  type CheckHit,
  type TurnTexts,
} from './check-form.js';
import type { TurnWork } from './turn-work.js';

const CHECK_MS = 50;
const ALL_MS = 500;

/** `failed`: it threw or used its own time. `not-run`: the turn's time was spent. */
export type CheckOutcome =
  | { readonly kind: 'hit'; readonly hit: CheckHit }
  | { readonly kind: 'clean' | 'failed' | 'not-run' };

function outcomeOf(forms: readonly CheckForm[], texts: TurnTexts): CheckOutcome {
  for (const form of forms) {
    const hit = findBreak(form, texts);
    if (hit !== undefined) return { kind: 'hit', hit };
  }
  return { kind: 'clean' };
}

/** What the context's one script calls. */
interface Job {
  run: () => CheckOutcome | TurnTexts | undefined;
}

/** One outcome for each check, in the order given. */
export function runChecks(
  checks: readonly { readonly forms: readonly CheckForm[] }[],
  work: TurnWork,
): CheckOutcome[] {
  // Asked for here, so that no command pays for it at start.
  const vm = process.getBuiltinModule('node:vm');
  const job: Job = { run: () => undefined };
  const box = vm.createContext(job);
  const call = new vm.Script('run()');
  const limited = <T extends CheckOutcome | TurnTexts>(timeout: number, run: () => T): T => {
    job.run = run;
    return call.runInContext(box, { timeout });
  };
  const end = wallMs() + ALL_MS;
  let texts: TurnTexts;
  try {
    texts = limited(ALL_MS, () => turnTexts(work));
  } catch {
    return checks.map(() => ({ kind: 'not-run' }));
  }
  return checks.map(({ forms }) => {
    const left = Math.floor(end - wallMs());
    if (left < 1) return { kind: 'not-run' };
    try {
      return limited(Math.min(CHECK_MS, left), () => outcomeOf(forms, texts));
    } catch {
      // A check cut short by the turn's limit is not at fault.
      return { kind: left < CHECK_MS ? 'not-run' : 'failed' };
    }
  });
}
