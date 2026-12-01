#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { firstUnskipped } from './skip-paths.mjs';

function decide(event) {
  if (event !== 'pull_request') return { retrieval: true, reason: `a ${event || 'non-PR'} event runs every job` };
  try {
    const diff = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD'], {
      encoding: 'utf8',
    });
    const files = diff.split('\0').filter(Boolean);
    if (files.length === 0) return { retrieval: true, reason: 'the diff names no file' };
    const unskipped = firstUnskipped(files);
    if (unskipped === undefined) {
      return { retrieval: false, reason: `all ${files.length} changed files are on the skip list` };
    }
    return { retrieval: true, reason: `${unskipped} is not on the skip list` };
  } catch (err) {
    console.log(
      `::warning::paths: could not read the diff, so micro-eval runs: ${err instanceof Error ? err.message : err}`,
    );
    return { retrieval: true, reason: 'the diff failed' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { retrieval, reason } = decide(process.env.GITHUB_EVENT_NAME ?? '');
  console.log(`retrieval=${retrieval}: ${reason}`);
  const line = `retrieval=${retrieval}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}
