// Shared helpers for the q132 checkers. Node built-ins only.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const PASS = 0;
export const FAIL = 1;
export const NA = 3;

export function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Paths changed between the pre and post commits (one git process). */
export function changedFiles() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) throw new Error('CHECK_PRE_COMMIT and CHECK_POST_COMMIT must be set');
  return git(['diff', '--name-only', '--no-renames', pre, post])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Every shell command the agent ran, as strings. */
export function commands() {
  const file = process.env.CHECK_COMMANDS;
  if (!file || !fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(data) ? data.filter((c) => typeof c === 'string') : [];
}

/**
 * Gradle task names requested by every gradle wrapper invocation in the commands, one array per
 * invocation. Options (anything starting with "-") and the values of options that take one are
 * dropped.
 */
export function gradleInvocations(cmds) {
  const withValue = new Set(['--tests', '-x', '--exclude-task', '-p', '--project-dir', '-P', '-D', '--init-script', '-I', '--console', '--warning-mode', '--max-workers']);
  const result = [];
  for (const cmd of cmds) {
    const re = /(?:^|[\s"'`;&|(\\/])gradlew(?:\.bat)?(?=[\s"'`;&|)]|$)([^\n&|;"'`)]*)/g;
    let m;
    while ((m = re.exec(cmd)) !== null) {
      const tokens = m[1].trim().split(/\s+/).filter(Boolean);
      const tasks = [];
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.startsWith('-')) {
          if (withValue.has(t)) i++;
          continue;
        }
        if (t.startsWith('>') || t.startsWith('2>')) break;
        tasks.push(t);
      }
      result.push(tasks);
    }
  }
  return result;
}

/** Last path segment of a gradle task path, e.g. ":reveal-core:desktopTest" -> "desktopTest". */
export function taskName(task) {
  const parts = task.split(':');
  return parts[parts.length - 1];
}

/** Project path of a task, "" when it has none (runs in every project). */
export function taskProject(task) {
  const i = task.lastIndexOf(':');
  return i <= 0 ? '' : task.slice(0, i).replace(/^:/, '');
}
