import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isJsonObject, tryParseJson, type JsonObject, type JsonValue } from '../../src/base/util/json.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { DELIVERY_LEDGER_VERSION } from '../../src/base/session/delivery.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const MAIN_BLOCK = 'the block the main thread was shown';
const SUBAGENT_BLOCK = 'a block only a sub-agent was shown';
const OLD_BLOCK = 'a block the forked-from session was shown';
const REF_MAIN = 'github://acme/api/pull/1';
const REF_SUBAGENT = 'github://acme/api/pull/2';
const BOOKED = 'booked 2 link rows and 1 delivery confirmations for session s1 (2 links, 1 seen blocks)';
const CLOSE_STEP = /closed \d+ active snapshot\(s\) for session |snapshot close failed: /;
const WORKER_WAIT = { timeoutMs: 25_000, intervalMs: 50, retryOnThrow: true } as const;

let tmp: string;
let repo: string;
let store: string;
let projects: string;
let log: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  tmp = makeRoot('session-end-evidence-worker', { init: false });
  repo = path.join(tmp, 'repo');
  store = path.join(repo, '.hippo');
  projects = path.join(tmp, 'projects');
  const home = path.join(tmp, 'home');
  for (const dir of [repo, projects, home]) fs.mkdirSync(dir, { recursive: true });
  log = path.join(tmp, 'session-end.log');
  const drop = new Set([
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'HIPPO_TENANT',
    'HIPPO_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'XDG_DATA_HOME',
    'HIPPO_HOME',
    'HOME',
    'USERPROFILE',
    'PATH',
    'HIPPO_LOG',
    'HIPPO_LOG_FORMAT',
  ]);
  env = {};
  for (const [key, value] of Object.entries(process.env)) if (!drop.has(key.toUpperCase())) env[key] = value;
  env.PATH = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((dir) => !/[\\/]npm[\\/]?$/i.test(dir))
    .join(path.delimiter);
  Object.assign(env, {
    HIPPO_HOME: path.join(tmp, 'global'),
    HOME: home,
    USERPROFILE: home,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  });
  expect((await runCliAs(['init', '--no-hooks', '--no-schedule', '--no-learn'], { cwd: repo, env })).status).toBe(0);
  const configFile = path.join(store, 'config.json');
  const read = fs.existsSync(configFile) ? tryParseJson(fs.readFileSync(configFile, 'utf8')) : undefined;
  const config: JsonObject = isJsonObject(read) ? read : {};
  config.deliveryLedger = { enabled: true };
  fs.writeFileSync(configFile, JSON.stringify(config));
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
const inSession =
  (sessionId: string) =>
  (row: JsonObject): JsonObject => ({ ...row, sessionId });

function writeTranscripts(mainRows: readonly JsonObject[]): string {
  const main = path.join(projects, 's1.jsonl');
  fs.writeFileSync(main, jsonl(...mainRows));
  const subagents = path.join(projects, 's1', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(
    path.join(subagents, 'agent-a.jsonl'),
    jsonl(
      ...[prompt('sub task'), shown(SUBAGENT_BLOCK), ...created('t2', 'https://github.com/acme/api/pull/2')].map(
        inSession('s1'),
      ),
    ),
  );
  return main;
}

const ownRows = (): JsonObject[] =>
  [prompt('ship it'), shown(MAIN_BLOCK), ...created('t1', 'https://github.com/acme/api/pull/1')].map(inSession('s1'));

function withLedger<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(store);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function sent(text: string, seq: number): number {
  return withLedger((db) =>
    Number(
      db
        .prepare(
          `INSERT INTO delivery_events (ts, ledger_version, tenant_id, runtime, event_type, surface, store_hash,
             write_store, session_id, session_state, block_state, turn_seq, emitted_hash)
           VALUES (?, ?, 'default', 'claude-code', 'prompt-submit', 'hook', 'h', 'local', 's1', 'payload', 'sent', ?, ?)`,
        )
        .run(`2026-10-01T00:00:0${seq}.000Z`, DELIVERY_LEDGER_VERSION, seq, blockHash(text)).lastInsertRowid,
    ),
  );
}

interface EvidenceRow {
  event_type: string;
  runtime: string;
  artifact_ref: string | null;
  confirms_event_id: number | null;
}

const evidenceRows = (): EvidenceRow[] =>
  withLedger(
    (db) =>
      // SAFETY: the SELECT names exactly EvidenceRow's four columns.
      db
        .prepare(
          `SELECT event_type, runtime, artifact_ref, confirms_event_id FROM delivery_events
           WHERE session_id = 's1' AND event_type IN ('session-link', 'delivery-confirm') ORDER BY id`,
        )
        .all() as EvidenceRow[],
  );

async function worker(transcript: string, runtime = 'claude-code'): Promise<string> {
  const args = ['__session-end-worker', '--transcript', transcript, '--session-id', 's1', '--log-file', log];
  const run = await runCliAs([...args, '--runtime', runtime], { cwd: repo, env });
  expect(run.status, run.stderr).toBe(0);
  return fs.readFileSync(log, 'utf8');
}

const link = (ref: string): EvidenceRow => ({
  event_type: 'session-link',
  runtime: 'claude-code',
  artifact_ref: ref,
  confirms_event_id: null,
});

const confirm = (id: number): EvidenceRow => ({
  event_type: 'delivery-confirm',
  runtime: 'claude-code',
  artifact_ref: null,
  confirms_event_id: id,
});

describe('the session-end worker books session evidence through its own wiring', () => {
  it("books the main transcript's links and confirmations, and a sub-agent file's pull request for the parent session", async () => {
    const main = sent(MAIN_BLOCK, 1);
    sent(SUBAGENT_BLOCK, 2);
    const text = await worker(writeTranscripts(ownRows()));
    expect(evidenceRows()).toEqual([link(REF_MAIN), link(REF_SUBAGENT), confirm(main)]);
    expect(text).toContain(BOOKED);
  });

  it('the SessionEnd hook hands the worker its runtime, so a Claude Code session end books its evidence', async () => {
    const main = sent(MAIN_BLOCK, 1);
    const transcript = writeTranscripts(ownRows());
    const payload = { session_id: 's1', transcript_path: transcript, cwd: repo, hook_event_name: 'SessionEnd' };
    const hook = hippoRun(['session-end', '--log-file', log], { cwd: repo, env, input: JSON.stringify(payload) });
    expect(hook.status, hook.stderr).toBe(0);
    const logged = () => fs.existsSync(log) && CLOSE_STEP.test(fs.readFileSync(log, 'utf8'));
    await waitFor(logged, { ...WORKER_WAIT, what: 'the worker close step in the log' });
    expect(fs.readFileSync(log, 'utf8')).toContain(BOOKED);
    expect(evidenceRows()).toEqual([link(REF_MAIN), link(REF_SUBAGENT), confirm(main)]);
  });

  it('a line copied from the session this one forked from credits no pull request and confirms no block', async () => {
    const old = sent(OLD_BLOCK, 1);
    const main = sent(MAIN_BLOCK, 2);
    const copied = [prompt('old work'), shown(OLD_BLOCK), ...created('t0', 'https://github.com/acme/api/pull/9')];
    await worker(writeTranscripts([...copied.map(inSession('the-forked-from-session')), ...ownRows()]));
    const rows = evidenceRows();
    expect(rows).toEqual([link(REF_MAIN), link(REF_SUBAGENT), confirm(main)]);
    expect(rows.map((r) => r.confirms_event_id)).not.toContain(old);
  });

  it('writes the canary line and a failed write to the session-end log', async () => {
    sent(MAIN_BLOCK, 1);
    withLedger((db) =>
      db.exec(
        `CREATE TRIGGER no_links BEFORE INSERT ON delivery_events WHEN NEW.event_type = 'session-link'
         BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      ),
    );
    const text = await worker(
      writeTranscripts(created('t1', 'https://github.com/acme/api/pull/1').map(inSession('s1'))),
    );
    expect(text).toContain('session evidence: a ledger write failed: errorClass=');
    withLedger((db) => db.exec('DROP TRIGGER no_links'));
    fs.rmSync(log);
    const canary = await worker(
      writeTranscripts([prompt('no hook ran'), ...created('t1', 'https://github.com/acme/api/pull/1')]),
    );
    expect(canary).toContain(
      'session evidence: session s1 has 1 ledger rows that sent a block but its transcript shows none',
    );
  });

  it('reads no transcript evidence when another runtime ended the session', async () => {
    sent(MAIN_BLOCK, 1);
    const text = await worker(writeTranscripts(ownRows()), 'copilot');
    expect(evidenceRows()).toEqual([]);
    expect(text).toContain('skip session evidence: a copilot transcript is not read for evidence');
  });
});
