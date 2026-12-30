/** Auto-learn from errors and git history.
 *  Agents learn from failures without explicit hippo remember calls. */

import { stripVTControlCharacters } from 'node:util';
import { MemoryEntry, ERROR_TAG, createMemory, Layer } from '../../base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../base/memory/strength.js';
import { assessAutomaticMemory } from '../../base/memory/memory-quality.js';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { markZeroBytes } from '../../base/util/zero-byte.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import type { GitRunner } from '../../base/ports/git.js';
import { GIT_CALL_TIMEOUT_MS } from '../../base/util/time.js';
import { lastCodePointSafe, truncateCodePointSafe } from '../../base/util/code-point-cut.js';

const AUTOLEARN_TEXT_CHARS = 500;
const AUTOLEARN_TAG_CHARS = 30;
/** The stack frames after the first of a trace, which can push the message out of the kept end. */
const LATER_STACK_FRAMES = /(?<=^[ \t]+at [^\n]+\n)(?:[ \t]+at [^\n]+(?:\n|$))+/gm;
/** A line that tells an error; "0 errors", "error-handling.test.ts" and "thiserror" do not. */
const TELLS_ERROR = /^(?![ \t]+at ).*(?:(?:\berror|ERROR|Error)\b(?![-./])|FAIL\b.*[:>]|● )/m;
/** How much of a long output is kept from its first error on, and of its end. */
const FIRST_ERROR_CHARS = 300;
const LAST_WORDS_CHARS = 195;
const MAX_LESSON_CHARS = 500;
// `feat!:` breaks something and `build: switch from ...` leaves a tool, so both are read whatever their type.
// "from" is a must: `test: switch tests to vitest` would mark every note that says "tests" stale.
const BREAKING_OR_MIGRATION =
  /^(?!docs\b)[a-z]+(?:\(.+?\))?(?:!:\s+|:\s+(?=(?:migrat|switch)\w*\s+from\s|deprecat))(.+)/i;

export interface FailedCommand {
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;
}

/** What tells the failure in an output of any length: its end, and the first error when that stands
 * before the end, as a test runner prints its count and coverage last. */
function tellingPart(output: string): string {
  // A colour code can stand inside a token and hide it from the redaction.
  const clean = redactSecretsStrict(markZeroBytes(stripVTControlCharacters(output))).trim();
  if (clean.length <= AUTOLEARN_TEXT_CHARS) return clean;
  const text = clean.replace(LATER_STACK_FRAMES, '');
  const first = Math.max(0, text.search(TELLS_ERROR));
  const opening = truncateCodePointSafe(text.slice(first), FIRST_ERROR_CHARS);
  const kept =
    first < text.length - AUTOLEARN_TEXT_CHARS
      ? `${opening}\n...\n${lastCodePointSafe(text, LAST_WORDS_CHARS)}`
      : lastCodePointSafe(text, AUTOLEARN_TEXT_CHARS);
  return `[truncated] ${kept.trim()}`;
}

/** A memory of a failed command, "Command '<cmd>' failed: <the telling part of its output>"; `hippo
 * watch` stores its text and tags through remember. */
export function captureError(
  { command, exitCode, stderr }: FailedCommand,
  tenantId: string | undefined,
  now: Date,
): MemoryEntry {
  // Strip leading env var assignments (KEY=val or key=val) before the actual command name
  const safeCmd =
    redactSecretsStrict(command.replace(/^([A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '').trim()) ||
    '(redacted)';
  const content = `Command '${safeCmd}' failed (exit ${exitCode}): ${tellingPart(stderr)}`;

  // Derive a sanitized tag from the command name (first word, strip path)
  const cmdBase = safeCmd.split(/\s+/)[0].replace(/[^a-zA-Z0-9-]/g, '');
  const tags = [ERROR_TAG, 'autolearn'];
  if (cmdBase) tags.push(cmdBase.toLowerCase().slice(0, AUTOLEARN_TAG_CHARS));

  return createMemory(
    content,
    {
      layer: Layer.Episodic,
      tags,
      source: 'autolearn',
      confidence: 'observed',
      tenantId,
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    },
    now,
  );
}

/** Parse git log output for actionable lessons.
 *  Looks for fix:, revert:, bug:, error:, hotfix: commits, breaking changes and migrations. */
export function extractLessons(gitLog: string, customPatterns?: string[]): string[] {
  const lessons: string[] = [];
  const lines = gitLog.split('\n');

  const prefixes =
    customPatterns?.join('|') ??
    'fix|revert|bug|error|hotfix|bugfix|refactor|perf|chore|breaking|deprecate';
  const typed = new RegExp(`^(?:${prefixes})(?:\\(.+?\\))?!?:\\s+(.+)`, 'i');
  const named = new RegExp(`^(?:${prefixes})(?:\\(.+?\\))?\\s+\\S`, 'i');
  const told = /\b(fixed|reverted|corrected|resolved|refactored|optimized|deprecated)\b.{3,100}/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith('commit ') ||
      trimmed.startsWith('Author:') ||
      trimmed.startsWith('Date:')
    ) {
      continue;
    }

    // Strip a leading git hash; the digit keeps a plain word such as "Revert".
    const subject = trimmed.replace(/^(?=[a-f0-9]*\d)[a-f0-9]{7,40}\s+/, '');

    // Without a colon the first word is part of the sentence, unless only a commit is named so.
    const message = (
      typed.exec(subject) ??
      BREAKING_OR_MIGRATION.exec(subject) ??
      /^(?:revert|hotfix|bugfix)\s+(.+)/i.exec(subject)
    )?.[1];
    const lesson = (message ?? (named.test(subject) || told.test(subject) ? subject : '')).trim();
    if (lesson.length > 5 && lesson.length < MAX_LESSON_CHARS) {
      lessons.push(/^revert\b/i.test(subject) ? `Reverted: ${lesson}` : lesson);
    }
  }

  return [...new Set(lessons)];
}

/** Split parsed lessons into ones worth storing and low-information ones; kept out of
 * `extractLessons` so that published parser's output cannot change. Order is preserved in both
 * arrays, and both hold lessons with secret shapes redacted. */
export function partitionLessons(lessons: string[]) {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const lesson of lessons.map((l) => redactSecretsStrict(l))) {
    if (assessAutomaticMemory(lesson).accepted) {
      kept.push(lesson);
    } else {
      dropped.push(lesson);
    }
  }
  return { kept, dropped };
}

/** By exit code, since git words errors per locale: 1 is a repo with no commits, 128 a broken one. */
function hasNoCommits(git: GitRunner, cwd: string): boolean {
  const args = ['rev-parse', '--verify', '--quiet', 'HEAD'];
  const probe = git.run(args, { cwd, timeoutMs: GIT_CALL_TIMEOUT_MS, stderr: 'drop' });
  return !probe.ok && probe.status === 1;
}

/** Fetch recent git log lines (subject lines only).
 *  days: how many days of history to include. */
export function fetchGitLog(git: GitRunner, cwd: string, days: number): string {
  const args = ['log', `--since=${days} days ago`, '--pretty=format:%s'];
  const read = git.run(args, { cwd, timeoutMs: GIT_CALL_TIMEOUT_MS, stderr: 'keep' });
  if (read.ok) return read.stdout;
  // A new repo has no history yet: that is a normal start, not a failure to report.
  if (hasNoCommits(git, cwd)) return '';
  log.warn(`autolearn: git log unavailable: ${errorMessage(read.error)}`, errorFields(read.error));
  return '';
}
