import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import { heldLog, sessionEndWork, type SessionEndWork } from '../../src/api/session-end.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { readTranscriptEvidence } from '../../src/surface/capture/transcript-evidence.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadActiveTaskSnapshot, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

const TENANT = 'default';
const MAIN_BLOCK = 'the block the main thread was shown';
const SUBAGENT_BLOCK = 'a block only a sub-agent was shown';
const REF_MAIN = 'github://acme/api/pull/1';
const REF_SUBAGENT = 'github://acme/api/pull/2';

let root: string;
let projects: string;
let lines: string[];

beforeEach(() => {
  root = makeRoot('session-end-evidence', { config: { deliveryLedger: { enabled: true } } });
  projects = path.join(root, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  lines = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const jsonl = (...rows: readonly JsonValue[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

const prompt = (text: string): JsonObject => ({ type: 'user', message: { role: 'user', content: text } });
const shown = (text: string): JsonObject => ({
  type: 'attachment',
  attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [text] },
});
const created = (id: string, url: string): JsonObject[] => [
  {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'gh pr create' } }],
    },
  },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: url }] } },
];

function writeTranscripts(): string {
  const main = path.join(projects, 's1.jsonl');
  fs.writeFileSync(
    main,
    jsonl(prompt('ship it'), shown(MAIN_BLOCK), ...created('t1', 'https://github.com/acme/api/pull/1')),
  );
  const subagents = path.join(projects, 's1', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(
    path.join(subagents, 'agent-a.jsonl'),
    jsonl(prompt('sub task'), shown(SUBAGENT_BLOCK), ...created('t2', 'https://github.com/acme/api/pull/2')),
  );
  fs.writeFileSync(path.join(subagents, 'agent-b.jsonl'), 'not json\n{"torn":\n');
  return main;
}

function withLedger<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

const sentAt = (seq: number): string => new Date(Date.now() - 300_000 + seq * 1000).toISOString();

function sent(text: string, seq: number): number {
  return withLedger((db) =>
    Number(
      db
        .prepare(
          `INSERT INTO delivery_events (ts, ledger_version, tenant_id, runtime, event_type, surface, store_hash,
             write_store, session_id, session_state, block_state, turn_seq, emitted_hash)
           VALUES (?, 4, ?, 'claude-code', 'prompt-submit', 'hook', 'h', 'local', 's1', 'payload', 'sent', ?, ?)`,
        )
        .run(sentAt(seq), TENANT, seq, blockHash(text)).lastInsertRowid,
    ),
  );
}

interface EvidenceRow {
  session_id: string;
  event_type: string;
  artifact_ref: string | null;
  confirms_event_id: number | null;
}

const evidenceRows = (): EvidenceRow[] =>
  withLedger(
    (db) =>
      // SAFETY: the SELECT names exactly EvidenceRow's four columns.
      db
        .prepare(
          `SELECT session_id, event_type, artifact_ref, confirms_event_id FROM delivery_events
           WHERE event_type IN ('session-link', 'delivery-confirm') ORDER BY id`,
        )
        .all() as EvidenceRow[],
  );

type Work = SessionEndWork<string, { readonly turns: readonly string[] }>;

function work(over: Partial<Work> = {}): Work {
  return {
    mode: 'full',
    sessionId: 's1',
    transcriptPath: undefined,
    log: (line) => {
      lines.push(line);
    },
    held: heldLog((line) => lines.push(line)),
    sleep: async () => {},
    importAgentNotes: async () => {},
    readScan: () => null,
    cursor: { after: (_id, _file, turns) => turns, save: () => {} },
    currentProject: () => 'the-project',
    capture: async () => true,
    digest: async () => {},
    workingState: () => null,
    evidence: () => ({}),
    runtime: 'claude-code',
    sessionEvidence: readTranscriptEvidence,
    ...over,
  };
}

describe('sessionEndWork session evidence', () => {
  it("books the main transcript's links and confirmations, and a sub-agent file's pull request for the parent session", async () => {
    const transcriptPath = writeTranscripts();
    const main = sent(MAIN_BLOCK, 1);
    sent(SUBAGENT_BLOCK, 2);
    await sessionEndWork(cliApiContext(root, TENANT), work({ transcriptPath }));
    expect(evidenceRows()).toEqual([
      { session_id: 's1', event_type: 'session-link', artifact_ref: REF_MAIN, confirms_event_id: null },
      { session_id: 's1', event_type: 'session-link', artifact_ref: REF_SUBAGENT, confirms_event_id: null },
      { session_id: 's1', event_type: 'delivery-confirm', artifact_ref: null, confirms_event_id: main },
    ]);
    expect(lines).toContain('booked 2 link rows and 1 delivery confirmations for session s1 (2 links, 1 seen blocks)');
  });

  it('turn mode reads no transcript evidence and books nothing', async () => {
    const transcriptPath = writeTranscripts();
    sent(MAIN_BLOCK, 1);
    await sessionEndWork(cliApiContext(root, TENANT), work({ mode: 'turn', transcriptPath }));
    expect(evidenceRows()).toEqual([]);
    expect(lines.filter((line) => line.includes('session evidence'))).toEqual([]);
  });

  it('reads no transcript evidence for a session another runtime ended', async () => {
    const transcriptPath = writeTranscripts();
    sent(MAIN_BLOCK, 1);
    await sessionEndWork(cliApiContext(root, TENANT), work({ runtime: 'copilot', transcriptPath }));
    expect(evidenceRows()).toEqual([]);
    expect(lines).toContain('skip session evidence: a copilot transcript is not read for evidence');
  });

  it('a store with no ledger group still writes the handoff and closes the snapshot', async () => {
    const transcriptPath = writeTranscripts();
    saveActiveTaskSnapshot(root, TENANT, { task: 't', summary: 's', nextStep: 'n', sessionId: 's1' });
    const ctx = cliApiContext(root, TENANT);
    const { ledger: _ledger, ...store } = ctx.store;
    await sessionEndWork({ ...ctx, store, reach: { ...ctx.reach!, ledger: undefined } }, work({ transcriptPath }));
    expect(evidenceRows()).toEqual([]);
    expect(lines).toContain('skip session evidence: no delivery ledger is on for this store (2 links, 1 seen blocks)');
    expect(lines).toContain('wrote handoff for session s1');
    expect(loadActiveTaskSnapshot(root, TENANT)).toBeNull();
  });
});

describe('readTranscriptEvidence', () => {
  it('takes seen blocks from the main transcript only and links from every file', async () => {
    const transcriptPath = writeTranscripts();
    expect(await readTranscriptEvidence({ sessionId: 's1', transcriptPath })).toEqual({
      links: [REF_MAIN, REF_SUBAGENT],
      seen: [blockHash(MAIN_BLOCK)],
    });
  });

  it('a missing, unreadable or malformed file never throws', async () => {
    const empty = { links: [], seen: [] };
    const read = (transcriptPath: string, sessionId = 's1') => readTranscriptEvidence({ sessionId, transcriptPath });
    expect(await read(path.join(projects, 'missing.jsonl'))).toEqual(empty);
    expect(await read(projects)).toEqual(empty);
    const torn = path.join(projects, 'torn.jsonl');
    fs.writeFileSync(torn, '\u0000\u0001garbage\n{"type":\n[]\n');
    expect(await read(torn, '../escape')).toEqual(empty);
  });

  it("skips the lines another session's id names, in the main file and in a sub-agent file", async () => {
    const transcriptPath = writeTranscripts();
    const copied = (row: JsonObject): JsonObject => ({ ...row, sessionId: 'the-forked-from-session' });
    const own = (row: JsonObject): JsonObject => ({ ...row, sessionId: 's1' });
    fs.writeFileSync(
      transcriptPath,
      jsonl(
        ...[prompt('old'), shown(SUBAGENT_BLOCK), ...created('t0', 'https://github.com/acme/api/pull/9')].map(copied),
        ...[prompt('ship it'), shown(MAIN_BLOCK), ...created('t1', 'https://github.com/acme/api/pull/1')].map(own),
      ),
    );
    fs.writeFileSync(
      path.join(projects, 's1', 'subagents', 'agent-b.jsonl'),
      jsonl(...created('t3', 'https://github.com/acme/api/pull/3').map(copied)),
    );
    expect(await readTranscriptEvidence({ sessionId: 's1', transcriptPath })).toEqual({
      links: [REF_MAIN, REF_SUBAGENT],
      seen: [blockHash(MAIN_BLOCK)],
    });
  });
});
