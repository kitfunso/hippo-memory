// The Copilot hook commands on a VS Code chat: the Stop hook per turn, and Claude Code settings that fire on a VS Code chat.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { compactionRows } from '../_helpers/compaction-hooks.js';
import { copilotEventsJsonl, copilotPayload } from '../_helpers/copilot-hooks.js';
import { loadActiveTaskSnapshot, loadAllEntries } from '../_helpers/root-forms.js';
import { s, hippo, initStoreIn, waitForLog, useCopilotScratch, removeScratch } from '../_helpers/copilot-hooks-cli.js';
import { waitFor } from '../_helpers/wait-for.js';

useCopilotScratch();

afterEach(() => {
  removeScratch();
});

const VSCODE_SESSION = 'vscode-sess-1';
const TURN_DONE = 'skip snapshot close: turn mode';
const FIRST_LESSON = 'retry budget at three attempts';

/** Writes the chat log where VS Code keeps it, `<User>/workspaceStorage/<id>/github.copilot-chat/transcripts/<session id>.jsonl`. */
function writeVscodeTranscript(text: string, session = VSCODE_SESSION): string {
  const file = path.join(
    s.dir,
    'vscode-data',
    'Code',
    'User',
    'workspaceStorage',
    'h1',
    'github.copilot-chat',
    'transcripts',
    `${session}.jsonl`,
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

  it('warns once when the payload cwd does not exist, and saves into the store of the folder it ran in', async () => {
    const other = path.join(s.dir, 'other');
    const otherRoot = initStoreIn(other);
    const payload = copilotPayload('Stop', path.join(s.dir, 'gone'), writeVscodeTranscript(copilotEventsJsonl()));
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

describe('a reply in VS Code', () => {
  const handoffs = (): number => {
    const db = openHippoDb(s.hippoRoot);
    try {
      return Number(db.prepare('SELECT COUNT(*) AS n FROM session_handoffs').get()?.n);
    } finally {
      closeHippoDb(db);
    }
  };

  it('is a whole close, with the words of the agent and a handoff', async () => {
    const log = path.join(s.dir, 'turn.log');
    const payload = copilotPayload('Stop', s.proj, writeVscodeTranscript(copilotEventsJsonl()));
    const args = ['session-end', '--runtime', 'copilot', '--turn', '--log-file', log];
    expect((await hippo(args, s.proj, s.env, payload)).status).toBe(0);
    await waitForLog(log, TURN_DONE, 50_000);
    expect(loadAllEntries(s.hippoRoot, 'default').some((e) => e.content.includes(FIRST_LESSON))).toBe(true);
    expect(handoffs()).toBe(1);
  });

  // With chat.useClaudeHooks on, VS Code runs the reply line of ~/.claude/settings.json too.
  it("is left alone by Claude Code's line only while hippo.json is installed", async () => {
    const own = path.join(s.dir, '.copilot', 'hooks', 'hippo.json');
    const typed = JSON.stringify({ type: 'user.message', data: { content: 'We decided to keep the Alder table' } });
    const sessions = path.join(s.dir, '.hippo', 'sessions');
    const reply = async (session: string): Promise<void> => {
      const transcript = writeVscodeTranscript(`${typed}\n`, session);
      const payload = { session_id: session, transcript_path: transcript, cwd: s.proj, hook_event_name: 'Stop' };
      const args = ['session-end', '--turn', '--runtime', 'claude-code', '--log-file', path.join(s.dir, 'claude.log')];
      expect((await hippo(args, s.proj, s.env, JSON.stringify(payload))).status).toBe(0);
    };
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '{}');
    await reply('vscode-left');
    fs.rmSync(own);
    await reply('vscode-saved');
    await waitFor(() => fs.existsSync(path.join(sessions, 'vscode-saved.cursor.json')), { what: 'the reply save' });
    expect(fs.readdirSync(sessions).filter((name) => name.startsWith('vscode-left'))).toEqual([]);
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
