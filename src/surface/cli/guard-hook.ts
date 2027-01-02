// The one decision about the Stop entry of `hippo guard-check`: a code guard or a rule check to run.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { hasEvent } from '../../base/guards/guard-log.js';
import { envCaptureScripted, envClaudeCodeEntrypoint, envReadOnly } from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { RuleCheck } from '../../domain/rule-page/checks.js';
import type { Line, RulePage } from '../../domain/rule-page/page.js';
import { waitForFileLock } from '../../host/file-lock.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { guardFiles, needsCheck, type GuardEntry } from '../../infra/guards/guard-files.js';
import { rulePagePath } from '../../infra/rule-page-file.js';
import { SCRIPTED_CLAUDE_ENTRYPOINT } from '../capture/transcript.js';
import { claudeHasHippoHooks, guardHookOn, setGuardHook } from '../hooks-install/json-hooks.js';
import { runnableChecks } from './checks-live.js';
import { cliGlobalRoot } from './cli-global.js';

export interface GuardSync {
  readonly guards: readonly GuardEntry[];
  /** The rule checks that may ask now. */
  readonly checks: readonly RuleCheck[];
  readonly changed: boolean;
  /** This sync added the entry while there are rule checks. */
  readonly added: boolean;
  /** The entry is in Claude Code's settings. */
  readonly hooked: boolean;
}

async function onlyFromNpx(): Promise<boolean> {
  const { skipsUnderNpx } = await import('./install-steps.js');
  return skipsUnderNpx('no guard hook was added');
}

/** Read every input under the lock so the last writer always sees concurrent changes. `mayRemove`:
 * the caller changed what this home owns, so the entry may go even with nothing left here. */
export async function syncGuardHook({ mayRemove = false } = {}): Promise<GuardSync> {
  const root = cliGlobalRoot();
  const files = guardFiles(root);
  fs.mkdirSync(path.dirname(files.lock), PRIVATE_DIR);
  const take = waitForFileLock(files.lock);
  if (take.kind !== 'taken') {
    const why = take.kind === 'unusable' ? `: ${errorMessage(take.cause)}` : '';
    throw new Error(`Could not lock the guard hook${why}. Run the command again.`);
  }
  try {
    const enabled = files.enabled();
    const guards = enabled ? files.list() : [];
    const checks = runnableChecks(root, files.events());
    const had = guardHookOn();
    const forChecks = checks.length > 0 && (had || claudeHasHippoHooks());
    const want = (enabled && needsCheck(guards)) || forChecks;
    // Another hippo home can own the entry in the same Claude settings file.
    const owns = enabled || mayRemove || want || fs.existsSync(rulePagePath(root));
    // With nothing to add or take out, a settings file hippo cannot edit is not its concern.
    const may = owns && (want || had);
    const changed = may && !(want && !had && (await onlyFromNpx())) && setGuardHook(want);
    const hooked = changed ? want : had;
    return { guards, checks, changed, added: changed && !had && forChecks, hooked };
  } finally {
    take.lock.release();
  }
}

const NAMED_RULES = 3;
const quoted = ({ rule }: RuleCheck): string => `"${rule.replace(/[.!]+$/, '')}"`;

/** The one line that tells the user which rules are checked now, and how to stop one. */
export function newChecksLine(checks: readonly RuleCheck[]): string {
  const [first] = checks;
  if (checks.length === 1) {
    return (
      `hippo now checks rule ${first!.n} at the end of each reply: ${quoted(first!)}. ` +
      `Stop it: hippo guard off ${first!.n}`
    );
  }
  const named = checks.slice(0, NAMED_RULES).map((check) => `${check.n} ${quoted(check)}`);
  const left = checks.length - named.length;
  const rest = left > 0 ? ` and ${left} more (hippo guard list)` : '';
  return (
    `hippo now checks ${checks.length} of your rules at the end of each reply: ` +
    `${named.join(', ')}${rest}. Stop one: hippo guard off <its number>`
  );
}

/** The line for a chat start about the checks of `linesOf` that no chat start has named, or
 * undefined. Each is named once, so the log takes it before the line is shown. */
export function untoldChecksLine(linesOf: (page: RulePage) => readonly Line[]): string | undefined {
  // Nobody reads the start of a scripted chat.
  const scripted = SCRIPTED_CLAUDE_ENTRYPOINT.test(envClaudeCodeEntrypoint() ?? '');
  if (envReadOnly() || (scripted && !envCaptureScripted())) return undefined;
  try {
    const files = guardFiles(cliGlobalRoot());
    const events = files.events();
    const fresh = runnableChecks(cliGlobalRoot(), events, linesOf).filter(
      ({ id }) => !hasEvent(events, id, 'told'),
    );
    if (fresh.length === 0 || !guardHookOn()) return undefined;
    const at = new Date().toISOString();
    for (const { id } of fresh) {
      files.append({ at, guard: id, session: '', turn: '', kind: 'told' });
    }
    return newChecksLine(fresh);
  } catch (err) {
    // The chat still gets its rules, and a later start names the checks.
    log.debug('the new rule checks were not named', errorFields(err));
    return undefined;
  }
}

/** The sync that ends a `hippo rules` or `hippo hook install` command. Its work is saved, so a
 * settings fault is one line and not a failed command. `before` holds the checks that ran
 * before it. */
export async function syncAfter(before: ReadonlySet<string>, mayRemove = false): Promise<void> {
  try {
    const { checks, added, hooked } = await syncGuardHook({ mayRemove });
    const fresh = hooked && checks.some((check) => !before.has(check.id));
    if (checks.length > 0 && (added || fresh)) {
      console.log(newChecksLine(checks));
    }
  } catch (err) {
    console.log(`The check at the end of each reply was not updated: ${errorMessage(err)}`);
  }
}

/** The ids of the checks that ask now, read before a command changes them. */
export function liveCheckIds(): ReadonlySet<string> {
  const root = cliGlobalRoot();
  try {
    return new Set(runnableChecks(root, guardFiles(root).events()).map((check) => check.id));
  } catch (err) {
    // A build must not stop here; the sync after it names the same fault in one line.
    log.debug('the guard log cannot be read', errorFields(err));
    return new Set();
  }
}
