#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { microEvalTrace } from './micro-eval-trace.mjs';

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock)$/;
const MIGRATIONS = 'src/db/migrations/';
const CI_YML = '.github/workflows/ci.yml';
const GATE_FILES = ['scripts/ci/retrieval-paths.mjs', 'scripts/ci/micro-eval-trace.mjs', 'scripts/lib/source-text.mjs'];

export function parseNameStatus(text) {
  const parts = text.split('\0');
  const changes = [];
  for (let i = 0; i < parts.length && parts[i] !== '';) {
    const status = parts[i][0];
    const paths = status === 'R' || status === 'C' ? [parts[i + 1], parts[i + 2]] : [parts[i + 1]];
    changes.push({ status, path: paths[paths.length - 1], from: paths[0] });
    i += 1 + paths.length;
  }
  return changes;
}

function reasonsFor(change, trace, base) {
  const { status, path, from } = change;
  const touched = [...new Set([path, from])];
  const reasons = [];
  for (const file of touched) {
    if (LOCKFILE.test(file)) reasons.push(`${file} is a lockfile`);
    if (file.startsWith(MIGRATIONS)) reasons.push(`${file} is a migration`);
    if (file === CI_YML) reasons.push(`${file} defines the job`);
    if (GATE_FILES.includes(file)) reasons.push(`${file} decides whether the job runs`);
  }
  if (trace.files.includes(path)) reasons.push(`${path} is in the micro-eval trace`);
  if ((status === 'D' || status === 'R') && base.files.includes(from)) {
    reasons.push(`${from} was in the micro-eval trace before this PR`);
  }
  if (status !== 'M' && status !== 'T') {
    const action = status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'renamed or copied';
    for (const file of touched) {
      const folder = posix.dirname(file);
      if (trace.folders.includes(folder) || base.folders.includes(folder)) {
        reasons.push(`${file} is ${action} in a traced folder`);
      }
    }
  }
  return reasons;
}

export function retrievalReasons(changes, trace, base = trace) {
  const untraced = (trace.untraced ?? []).map(
    (command) => `micro-eval runs "${command}", which the trace cannot follow`,
  );
  return [...untraced, ...changes.flatMap((change) => reasonsFor(change, trace, base))];
}

function baseTrace() {
  const dir = mkdtempSync(join(tmpdir(), 'micro-eval-base-'));
  try {
    execFileSync('git', ['worktree', 'add', '--detach', '--force', dir, 'HEAD^1'], { stdio: 'pipe' });
    return microEvalTrace(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    execFileSync('git', ['worktree', 'prune']);
  }
}

function decide(event) {
  if (event !== 'pull_request') return { retrieval: true, reasons: [`a ${event || 'non-PR'} event runs every job`] };
  try {
    const diff = execFileSync('git', ['diff', '--name-status', '-z', '-M', 'HEAD^1', 'HEAD'], { encoding: 'utf8' });
    const changes = parseNameStatus(diff);
    const trace = microEvalTrace();
    const removes = changes.some((change) => change.status === 'D' || change.status === 'R');
    const reasons = retrievalReasons(changes, trace, removes ? baseTrace() : trace);
    return { retrieval: reasons.length > 0, reasons: reasons.length ? reasons : ['no changed file is in the trace'] };
  } catch (err) {
    console.log(
      `::warning::paths: could not read the diff or a trace, so micro-eval runs: ${err instanceof Error ? err.message : err}`,
    );
    return { retrieval: true, reasons: ['the diff or a trace failed'] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { retrieval, reasons } = decide(process.env.GITHUB_EVENT_NAME ?? '');
  for (const reason of reasons) console.log(`retrieval=${retrieval}: ${reason}`);
  const line = `retrieval=${retrieval}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}
