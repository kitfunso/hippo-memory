// Which rule checks may still ask. The sync of the Stop entry and the Stop hook both count these.
import { parseCheckForms } from '../../base/guards/check-form.js';
import { guardCounts, hasEvent, type GuardEvent } from '../../base/guards/guard-log.js';
import { errorFields, log } from '../../base/util/log.js';
import { checksOf, type RuleCheck } from '../../domain/rule-page/checks.js';
import type { Line, RulePage } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { guardFiles } from '../../infra/guards/guard-files.js';
import { readRulePage } from '../../infra/rule-page-file.js';

const allLines = (page: RulePage): readonly Line[] => page.page?.lines ?? [];

/** The checks of the lines `linesOf` gives. Only the switches of the whole computer are read here:
 * a tenant or one project's settings differ per process and per folder. A check answered "Not
 * broken", or stopped by the user, is off. */
export function runnableChecks(
  globalRoot: string,
  events: readonly GuardEvent[],
  linesOf: (page: RulePage) => readonly Line[] = allLines,
): RuleCheck[] {
  try {
    if (guardFiles(globalRoot).stopped()) return [];
    if (isSharedStore(globalRoot) || !loadConfig(globalRoot).pinnedInject.enabled) return [];
    const file = readRulePage(globalRoot);
    if (file.kind !== 'page') return [];
    return checksOf(file.page, linesOf(file.page)).filter(
      ({ id, since }) => guardCounts(events, id, since).wrong === 0 && !hasEvent(events, id, 'off'),
    );
  } catch (err) {
    log.debug('the rule checks cannot be read', errorFields(err));
    return [];
  }
}

export interface CheckState {
  readonly id: string;
  /** The number of its line on the page. */
  readonly n: number;
  readonly rule: string;
  readonly state: 'live' | 'off';
  /** True when its last answer said "Not broken". */
  readonly answered: boolean;
  /** True after `hippo guard off <n>`. */
  readonly stopped: boolean;
  readonly asked: number;
  readonly wrong: number;
}

/** Each check of the page with its counts, for `hippo guard list`. */
export function checkStates(globalRoot: string, events: readonly GuardEvent[]): CheckState[] {
  const file = readRulePage(globalRoot);
  if (file.kind !== 'page') return [];
  const live = new Set(runnableChecks(globalRoot, events).map((check) => check.id));
  return checksOf(file.page, allLines(file.page)).map(({ id, n, rule, since }) => {
    const counts = guardCounts(events, id, since);
    const state = live.has(id) ? 'live' : 'off';
    const stopped = hasEvent(events, id, 'off');
    return { id, n, rule, state, answered: counts.wrong > 0, stopped, ...counts };
  });
}

/** The rules whose check says nothing: its form cannot be read, or a run failed since `since`. */
export function silentRules(
  globalRoot: string,
  events: readonly GuardEvent[],
  since: string,
): string[] {
  const file = readRulePage(globalRoot);
  if (file.kind !== 'page') return [];
  const failed = new Set(
    events.filter((e) => e.kind === 'failed' && e.at >= since).map((e) => e.guard),
  );
  const lines = allLines(file.page);
  const damaged = lines.filter((line) => line.check && parseCheckForms(line.check) === null);
  const cut = lines.filter((line) => checksOf(file.page, [line]).some(({ id }) => failed.has(id)));
  return lines.filter((line) => damaged.includes(line) || cut.includes(line)).map((l) => l.text);
}
