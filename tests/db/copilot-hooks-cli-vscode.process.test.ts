// The Copilot hook commands on a VS Code chat: the Stop hook per turn, and Claude Code settings that fire on a VS Code chat.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, it, expect, afterEach } from 'vitest';
import { compactionRows } from '../_helpers/compaction-hooks.js';
import { releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { copilotEventsJsonl, copilotPayload } from '../_helpers/copilot-hooks.js';
import { loadActiveTaskSnapshot, loadAllEntries } from '../_helpers/root-forms.js';
import { s, hippo, initStoreIn, waitForLog, useCopilotScratch, removeScratch } from '../_helpers/copilot-hooks-cli.js';

useCopilotScratch();

let holder: ChildProcess | null = null;

afterEach(async () => {
  await releaseStoreWriteLock(holder);
  holder = null;
  removeScratch();
});

const VSCODE_SESSION = 'vscode-sess-1';
const TURN_DONE = 'skip snapshot close: turn mode';
const FIRST_LESSON = 'retry budget at three attempts';

/** Writes the chat log where VS Code keeps it, `<User>/workspaceStorage/<id>/github.copilot-chat/transcripts/<session id>.jsonl`. */
function writeVscodeTranscript(text: string, sessionId = VSCODE_SESSION): string {
  const file = path.join(
    s.dir,
    'vscode-data',
    'Code',
    'User',
    'workspaceStorage',
    'h1',
    'github.copilot-chat',
    'transcripts',
    `${sessionId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

describe('hippo session-end --runtime copilot --turn (the VS Code Stop hook)', () => {
  const logFile = (): string => path.join(s.dir, 'turn.log');
  const memoriesWith = (text: string, hippoRoot = s.hippoRoot): number =>
    loadAllEntries(hippoRoot, 'default').filter((e) => e.content.includes(text)).length;
  const stopArgs = (log: string): string[] => ['session-end', '--runtime', 'copilot', '--turn', '--log-file', log];

  function stopPayload(transcript: string, over: { cwd?: string; sessionId?: string } = {}): string {
    const payload = copilotPayload('Stop', over.cwd ?? s.proj, transcript);
    if (over.sessionId === undefined) return payload;
    // SAFETY: copilotPayload returns the JSON object of one fixture.
    return JSON.stringify({ ...JSON.parse(payload), session_id: over.sessionId });
  }

  it('warns once when the payload cwd does not exist, and saves into the store of the folder it ran in', async () => {
    const other = path.join(s.dir, 'other');
    const otherRoot = initStoreIn(other);
    const payload = stopPayload(writeVscodeTranscript(copilotEventsJsonl()), { cwd: path.join(s.dir, 'gone') });
    fs.rmSync(logFile(), { force: true });
    const r = await hippo(stopArgs(logFile()), other, { ...s.env, HIPPO_LOG: 'warn' }, payload);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr.split('\n').filter((line) => line.includes('is not usable'))).toHaveLength(1);
    await waitForLog(logFile(), TURN_DONE, 50_000);
    expect(memoriesWith(FIRST_LESSON, otherRoot)).toBe(1);
    expect(memoriesWith(FIRST_LESSON)).toBe(0);
    expect(memoriesWith(FIRST_LESSON, s.globalRoot)).toBe(0);
  });
});

describe('hippo pre-compact from Claude Code settings on a VS Code chat', () => {
  // With chat.useClaudeHooks on, VS Code runs ~/.claude/settings.json hooks too, so Claude Code's PreCompact line fires in Copilot chats.
  it('with hippo.json installed leaves the chat to the Copilot hook: no record, no summariser text, no snapshot', async () => {
    fs.mkdirSync(path.join(s.copilotHome, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(s.copilotHome, 'hooks', 'hippo.json'), '{}');
    const logFile = path.join(s.dir, 'pre-compact.log');
    const r = await hippo(
      ['pre-compact', '--log-file', logFile],
      s.proj,
      s.env,
      copilotPayload('PreCompact', s.proj, writeVscodeTranscript(copilotEventsJsonl())),
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(compactionRows(s.hippoRoot)).toEqual([]);
    expect(fs.readFileSync(logFile, 'utf8')).toContain(
      'skip: VS Code payload, hippo.json runs pre-compact for this chat',
    );
    expect(loadActiveTaskSnapshot(s.hippoRoot, 'default')).toBeNull();
  });
});
