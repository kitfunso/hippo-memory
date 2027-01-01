// Which rule checks may still ask. The sync of the Stop entry and the Stop hook both count these.
import { guardCounts, type GuardEvent } from '../../base/guards/guard-log.js';
import { errorFields, log } from '../../base/util/log.js';
import { checksOf, type RuleCheck } from '../../domain/rule-page/checks.js';
import type { Line, RulePage } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { guardFiles } from '../../infra/guards/guard-files.js';
import { readRulePage } from '../../infra/rule-page-file.js';

const allLines = (page: RulePage): readonly Line[] => page.page?.lines ?? [];

/** The checks of the lines `linesOf` gives. Only the switches of the whole computer are read here:
 * a tenant or one project's settings differ per process and per folder. A check answered "Not
 * broken" is off. */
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
      (check) => guardCounts(events, check.id, check.since).wrong === 0,
    );
  } catch (err) {
    log.debug('the rule checks cannot be read', errorFields(err));
    return [];
  }
}
