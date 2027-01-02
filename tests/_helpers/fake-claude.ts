// Puts the fake `claude` of tests/fixtures alone on PATH, so no real `claude` can start.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { vi } from 'vitest';

const FAKE = resolve('tests/fixtures/fake-claude-print.mjs');

const systemPath = (): string =>
  process.platform === 'win32' ? join(process.env.SystemRoot ?? '', 'System32') : '/usr/bin:/bin';

/** A PATH with no `claude` on it. */
export function noClaudeOnPath(): void {
  vi.stubEnv('PATH', systemPath());
}

/** Stubs PATH under `dir` and returns the file that gets one line for each start. */
export function fakeClaudeOnPath(dir: string): string {
  const record = join(dir, 'record.jsonl');
  // A space in the folder name, as a user's home folder can have.
  const bin = join(dir, 'bin with space');
  mkdirSync(bin);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "${FAKE}" %*\r\n`);
  } else {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  vi.stubEnv('PATH', `${bin}${delimiter}${systemPath()}`);
  vi.stubEnv('FAKE_CLAUDE_RECORD', record);
  return record;
}

/** What the fake does; `join` overrides it for the join call. */
export interface FakeAnswer {
  stdout?: string;
  stderr?: string;
  exit?: number;
  hang?: boolean;
  readStdin?: boolean;
  /** Hangs from this start on. */
  hangAfter?: number;
  /** The answer waits until this file is there. */
  waitFile?: string;
  /** Answers from the prompt: a note for each message, then a line for each note. */
  echo?: boolean;
  /** Exits 1 for a prompt that holds this word. */
  failOn?: string;
  /** With `echo`: a run's question that holds this word gets an answer that is no JSON. */
  garbleOn?: string;
  /** With `echo`: each line of a join is the first 5 words of its note. */
  short?: boolean;
  /** The check of a join answers for no note. */
  mute?: boolean;
  join?: FakeAnswer;
  /** The answer of `claude auth status`. */
  auth?: FakeAnswer;
}

/** Sets what the fake under `dir` answers; a file, because Linux caps one variable at 128 KB. */
export function fakeClaudeAnswers(dir: string, answer: FakeAnswer): void {
  const file = join(dir, 'answer.json');
  writeFileSync(file, JSON.stringify(answer));
  vi.stubEnv('FAKE_CLAUDE_ANSWER', file);
}
