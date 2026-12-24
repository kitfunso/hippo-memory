// Codex keeps one history for all its windows, so the worker takes only a session of the closed window's folder.
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveCodexSessionTranscript } from '../../src/surface/capture/codex-session.js';
import { makeRoot } from '../_helpers/make-root.js';

let codexHome: string;
let project: string;
let other: string;

beforeEach(() => {
  const root = makeRoot('codex-session-folder', { init: false });
  codexHome = path.join(root, '.codex');
  project = path.join(root, 'project');
  other = path.join(root, 'other');
  for (const dir of [path.join(codexHome, 'sessions'), path.join(project, 'sub'), other]) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

function rollout(id: string, cwd: string | undefined): string {
  const file = path.join(codexHome, 'sessions', `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n');
  return file;
}

function resolve(cwd: string, typed: readonly string[], earlier = ''): string | null {
  const historyPath = path.join(codexHome, 'history.jsonl');
  const added = typed.map((id) => JSON.stringify({ session_id: id }) + '\n').join('');
  fs.writeFileSync(historyPath, earlier + added);
  const startOffsetBytes = Buffer.byteLength(earlier);
  return resolveCodexSessionTranscript({ codexHome, historyPath, startOffsetBytes, startedAtMs: 0, cwd });
}

describe('the Codex session of the window that closed', () => {
  it('is the one started in its folder, not a later one from another folder', () => {
    const own = rollout('own', project);
    rollout('theirs', other);
    expect(resolve(project, ['own', 'theirs'])).toBe(own);
  });

  it('is none when only another folder has a session', () => {
    rollout('theirs', other);
    expect(resolve(project, ['theirs'])).toBeNull();
    expect(resolve(project, [])).toBeNull();
  });

  it('is the session started by /new, never a later one of another folder', () => {
    rollout('first', project);
    const second = rollout('second', project);
    rollout('theirs', other);
    expect(resolve(project, ['first', 'second', 'theirs'])).toBe(second);
  });

  it('is the one with the last history line', () => {
    const first = rollout('first', project);
    rollout('second', project);
    expect(resolve(project, ['first', 'second', 'first'])).toBe(first);
  });

  it('is the newest rollout of the folder when no history line was added', () => {
    const old = rollout('old', project);
    const newest = rollout('new', project);
    const earlier = new Date(Date.now() - 60_000);
    fs.utimesSync(old, earlier, earlier);
    expect(resolve(project, [])).toBe(newest);
  });

  it('is found when resumed, with history lines from before this launch', () => {
    const own = rollout('resumed', project);
    expect(resolve(project, ['resumed'], JSON.stringify({ session_id: 'resumed' }) + '\n')).toBe(own);
  });

  it('is never a rollout that names no folder', () => {
    rollout('nocwd', undefined);
    expect(resolve(project, ['nocwd'])).toBeNull();
    expect(resolve(project, [])).toBeNull();
  });

  it('is found in the subfolder Codex started in, and is not the parent folder’s', () => {
    const own = rollout('nested', path.join(project, 'sub'));
    expect(resolve(path.join(project, 'sub'), ['nested'])).toBe(own);
    expect(resolve(project, ['nested'])).toBeNull();
  });

  it('is found without a history line, among other folders’ newer rollouts', () => {
    const own = rollout('exec', project);
    const theirs = rollout('theirs', other);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(theirs, later, later);
    expect(resolve(project, [])).toBe(own);
  });
});
