#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { microEvalTrace } from './micro-eval-trace.mjs';

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock)$/;
const MIGRATIONS = 'src/db/migrations/';
const CI_YML = '.github/workflows/ci.yml';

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

function reasonsFor(change, trace) {
  const { status, path, from } = change;
  const reasons = [];
  if (LOCKFILE.test(path)) reasons.push(`${path} is a lockfile`);
  if (path.startsWith(MIGRATIONS)) reasons.push(`${path} is a migration`);
  if (path === CI_YML) reasons.push(`${path} defines the job`);
  if (trace.files.includes(path)) reasons.push(`${path} is in the micro-eval trace`);
  if (status !== 'M' && status !== 'T') {
    for (const file of new Set([path, from])) {
      if (trace.folders.includes(posix.dirname(file))) {
        reasons.push(
          `${file} is ${status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'renamed or copied'} in a traced folder`,
        );
      }
    }
  }
  return reasons;
}

export function retrievalReasons(changes, trace) {
  return changes.flatMap((change) => reasonsFor(change, trace));
}

function decide(event) {
  if (event !== 'pull_request') return { retrieval: true, reasons: [`a ${event || 'non-PR'} event runs every job`] };
  try {
    const diff = execFileSync('git', ['diff', '--name-status', '-z', '-M', 'HEAD^1', 'HEAD'], { encoding: 'utf8' });
    const reasons = retrievalReasons(parseNameStatus(diff), microEvalTrace());
    return { retrieval: reasons.length > 0, reasons: reasons.length ? reasons : ['no changed file is in the trace'] };
  } catch (err) {
    console.log(`::warning::paths: no usable diff, so micro-eval runs: ${err instanceof Error ? err.message : err}`);
    return { retrieval: true, reasons: ['the diff failed'] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { retrieval, reasons } = decide(process.env.GITHUB_EVENT_NAME ?? '');
  for (const reason of reasons) console.log(`retrieval=${retrieval}: ${reason}`);
  const line = `retrieval=${retrieval}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}
