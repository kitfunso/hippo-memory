// One chat per agent that saves after each reply: its chat file, its hook payloads and its end, as each host sends them.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { takeFileLock } from '../../src/host/file-lock.js';
import { copilotScratch, type CopilotScratch } from './copilot-hooks.js';
import { hippoRun } from './spawn-hippo.js';
import { initTestStore } from './store-template.js';
import { waitFor } from './wait-for.js';

export const AGENTS = ['claude-code', 'codex', 'copilot'] as const;
export type Agent = (typeof AGENTS)[number];
export type Role = 'user' | 'assistant';

const CLAUDE_LOG = 'claude-code-sleep.log';
const LOGS = { 'claude-code': CLAUDE_LOG, codex: 'codex-sleep.log', copilot: 'copilot-sleep.log' } as const;
const WAIT_MS = 25_000;

type Payload = Record<string, JsonValue | undefined>;

const line = (value: Payload): string => `${JSON.stringify(value)}\n`;
const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

const SAID = {
  'claude-code': (role: Role, text: string) => ({ type: role, message: { role, content: [{ type: 'text', text }] } }),
  codex: (role: Role, text: string) => ({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  }),
  copilot: (role: Role, text: string) => ({ type: `${role}.message`, data: { content: text } }),
} as const;

export interface AgentChat {
  readonly s: CopilotScratch;
  readonly id: string;
  /** The chat file as the host writes it. */
  readonly file: string;
  readonly log: string;
  readonly say: (role: Role, ...texts: string[]) => void;
  /** Runs the reply hook as installed; `payload` overrides fields of the host's payload. */
  readonly reply: (payload?: Payload) => void;
  /** Runs the reply hook and waits until the worker it started has saved and ended. */
  readonly replySaved: () => Promise<void>;
  /** Ends the session as the host does and waits until the whole close has run. */
  readonly end: () => Promise<void>;
}

export function agentScratch(): CopilotScratch {
  const s = copilotScratch();
  for (const root of [s.hippoRoot, s.globalRoot]) initTestStore(root);
  s.env.HIPPO_SKIP_SCHEDULE = '1';
  return s;
}

function chatFile(s: CopilotScratch, agent: Agent, id: string): string {
  if (agent === 'claude-code') return path.join(s.dir, '.claude', 'projects', 'p', `${id}.jsonl`);
  if (agent === 'copilot') return path.join(s.copilotHome, 'session-state', id, 'events.jsonl');
  return path.join(s.dir, '.codex', 'sessions', `rollout-2026-12-30T10-00-00-${id}.jsonl`);
}

export const cursorFile = (s: CopilotScratch, id: string): string =>
  path.join(s.dir, '.hippo', 'sessions', `${id}.cursor.json`);

/** True once no worker of this chat runs or waits. Ask only after a sign that the worker has started. */
function workerGone(s: CopilotScratch, id: string): boolean {
  const base = path.join(s.dir, '.hippo', 'sessions', id);
  if (fs.existsSync(`${base}.queued`) || !fs.existsSync(`${base}.lock.db`)) return false;
  const take = takeFileLock(`${base}.lock.db`);
  if (take.kind !== 'taken') return false;
  take.lock.release();
  return true;
}

/** The arguments of the reply hook that each agent's hook file holds. */
export function replyArgs(s: CopilotScratch, agent: Agent): string[] {
  if (agent === 'copilot') return ['session-end', '--runtime', 'copilot', '--turn'];
  const args = ['session-end', '--turn', '--runtime', agent];
  return agent === 'codex' ? args : [...args, '--log-file', path.join(s.dir, '.hippo', 'logs', CLAUDE_LOG)];
}

function replyPayload(s: CopilotScratch, agent: Agent, id: string, file: string) {
  if (agent === 'copilot') {
    return { sessionId: id, timestamp: 1791374550000, cwd: s.proj, transcriptPath: file, stopReason: 'end_turn' };
  }
  const common = { session_id: id, transcript_path: file, cwd: s.proj, hook_event_name: 'Stop' };
  return agent === 'codex' ? { ...common, model: 'gpt-5.5-codex', turn_id: 'turn_7' } : common;
}

export function openChat(s: CopilotScratch, agent: Agent, id = '019a0000-1111-7222-8333-444455556666'): AgentChat {
  const file = chatFile(s, agent, id);
  const log = path.join(s.dir, '.hippo', 'logs', LOGS[agent]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = { type: 'session_meta', payload: { id, cwd: s.proj, source: 'cli' } };
  fs.writeFileSync(file, agent === 'codex' ? line(start) : '');
  const run = (args: string[], stdin: Payload | null): void => {
    const input = stdin === null ? '' : JSON.stringify(stdin);
    const r = hippoRun(args, { cwd: s.proj, env: s.env, input });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  };
  const reply = (payload: Payload = {}): void =>
    run(replyArgs(s, agent), { ...replyPayload(s, agent, id, file), ...payload });
  const waitForWorker = (sign: () => boolean, what: string) =>
    waitFor(() => sign() && workerGone(s, id), { what, timeoutMs: WAIT_MS });
  return {
    s,
    id,
    file,
    log,
    say: (role, ...texts) => {
      for (const text of texts) fs.appendFileSync(file, line(SAID[agent](role, text)));
    },
    reply,
    replySaved: async () => {
      const before = read(cursorFile(s, id));
      reply();
      await waitForWorker(() => read(cursorFile(s, id)) !== before, 'the reply save');
    },
    end: async () => {
      if (agent === 'codex') {
        fs.writeFileSync(path.join(s.dir, '.codex', 'history.jsonl'), line({ session_id: id }));
        const home = ['--codex-home', path.join(s.dir, '.codex')];
        const r = hippoRun(['__codex-session-end-worker', ...home, '--log-file', log], { cwd: s.proj, env: s.env });
        expect(r.status, r.stderr).toBe(0);
        return;
      }
      fs.rmSync(log, { force: true });
      if (agent === 'copilot') {
        run(['session-end', '--runtime', 'copilot'], { sessionId: id, cwd: s.proj, reason: 'user_exit' });
      } else {
        const payload = { session_id: id, transcript_path: file, cwd: s.proj, hook_event_name: 'SessionEnd' };
        run(['session-end', '--log-file', log], payload);
      }
      await waitForWorker(() => read(log).includes(`active snapshot(s) for session ${id}`), 'the whole close');
    },
  };
}
