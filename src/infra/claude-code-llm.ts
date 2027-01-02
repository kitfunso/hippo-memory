// The Llm port over the user's own `claude -p`: the prompt goes in on stdin, one JSON result comes out.
// hippo never reads a login: claude uses whatever the user set up.

import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { Llm, LlmFailure, LlmReply, LlmRequest, LlmUsage } from '../base/ports/llm.js';
import { processEnv } from '../base/util/env.js';
import {
  isJsonObject,
  isJsonString,
  tryParseJson,
  type JsonObject,
  type JsonValue,
} from '../base/util/json.js';
import { MAX_REPLY_BYTES, truncateCodePointSafe } from '../base/util/limits.js';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { redactSecretsStrict } from '../base/util/secret-detect.js';
import { killTree } from '../host/kill-tree.js';
import { spawnArgv } from '../host/spawn-argv.js';

const TIMEOUT_MS = 7 * 60_000;
const AUTH_TIMEOUT_MS = 10_000;
const AUTH_ARGV = [
  'claude',
  '--setting-sources',
  'project',
  '--settings',
  '{"disableAllHooks":true}',
  'auth',
  'status',
  '--json',
];
const PLANS: ReadonlySet<string> = new Set(['pro', 'max', 'team']);
const DETAIL_CHARS = 300;

export interface ClaudeCodeOptions {
  readonly system: string;
  /** The folder claude starts in, so it decides which project settings claude can see. */
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  /** Which settings files claude reads; `user` when absent. */
  readonly settings?: 'user' | 'project';
}

/** An Llm that starts `claude` from PATH once per call; the model and effort are pinned by flags,
 * so a request's `model` and `maxTokens` are not used. */
export function claudeCodeLlm(options: ClaudeCodeOptions): Llm {
  return { send: (request) => sendPrint(options, request) };
}

function printArgv({ system, settings = 'user' }: ClaudeCodeOptions): string[] {
  return [
    'claude',
    '-p',
    '--model',
    'sonnet',
    '--effort',
    'high',
    '--output-format',
    'json',
    '--tools',
    '',
    '--no-session-persistence',
    '--system-prompt',
    system,
    '--setting-sources',
    settings,
    '--settings',
    '{"disableAllHooks":true}',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    'default',
  ];
}

function failed(failure: LlmFailure): LlmReply {
  return { ok: false, failure };
}

// Redact first: a cut could leave half a key that no pattern knows.
const detail = (text: string): string =>
  truncateCodePointSafe(redactSecretsStrict(text), DETAIL_CHARS);

const stopped = (): LlmReply => failed({ kind: 'request', message: 'the call was stopped' });

function startFailure(error: Error): LlmReply {
  const message =
    errorCode(error) === 'ENOENT'
      ? 'claude was not found: install Claude Code'
      : detail(error.message);
  return failed({ kind: 'request', message, cause: error });
}

/** One run of `claude`, and how its output becomes a reply. */
interface Call {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly read: (stdout: string, stderr: string, code: number | null) => LlmReply;
}

type Input = Pick<LlmRequest, 'prompt' | 'signal'>;

async function sendPrint(options: ClaudeCodeOptions, request: LlmRequest): Promise<LlmReply> {
  if (request.signal?.aborted) return stopped();
  const env = {
    ...processEnv(),
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // Each call is a new question, so a cache write is paid for and never read.
    DISABLE_PROMPT_CACHING: '1',
  };
  const argv = printArgv(options);
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  return run({ argv, cwd: options.cwd, env, timeoutMs, read: readAnswer }, request);
}

async function run(call: Call, request: Input): Promise<LlmReply> {
  let child: ChildProcess;
  try {
    child = spawnArgv(call.argv, {
      cwd: call.cwd,
      env: call.env ?? processEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    return startFailure(err instanceof Error ? err : new Error(errorMessage(err)));
  }
  return watch(child, request, call);
}

function payerOf(status: JsonValue | undefined): 'plan' | 'login' | 'none' {
  if (!isJsonObject(status) || status.loggedIn !== true || status.authMethod !== 'claude.ai') {
    return 'none';
  }
  const plan = status.subscriptionType;
  return isJsonString(plan) && PLANS.has(plan) ? 'plan' : 'login';
}

/** Who pays for a call with these flags: a plan by name, a login that names no such plan, or neither. */
export async function claudePayer(cwd: string): Promise<'plan' | 'login' | 'none'> {
  // The answer holds the person's email address, so no other field of it is read or passed on.
  const read: Call['read'] = (stdout, _stderr, code) =>
    code === 0 ? { ok: true, text: stdout } : failed({ kind: 'request', message: 'not signed in' });
  const call = { argv: AUTH_ARGV, cwd, timeoutMs: AUTH_TIMEOUT_MS, read };
  const reply = await run(call, { prompt: '' });
  return reply.ok ? payerOf(tryParseJson(reply.text)) : 'none';
}

/** Keeps a stream's text up to the reply cap, and says when it is passed. */
function capture(stream: Readable | null, onOverflow: () => void): () => string {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= MAX_REPLY_BYTES) chunks.push(chunk);
    else onOverflow();
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

function watch(child: ChildProcess, request: Input, call: Call): Promise<LlmReply> {
  return new Promise((resolve) => {
    let done = false;

    const finish = (reply: LlmReply): void => {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      resolve(reply);
    };
    // A process that left the tree can hold the pipes open, so they are dropped, not waited for.
    const stop = (reply: LlmReply): void => {
      if (done) return;
      done = true;
      const running = child.exitCode === null && child.signalCode === null;
      const killed = running && child.pid !== undefined ? killTree(child.pid) : Promise.resolve();
      const end = (): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(reply);
      };
      void killed.then(end, end);
    };
    const onAbort = (): void => stop(stopped());
    const ms = call.timeoutMs;
    const limit = ms < 60_000 ? `${ms / 1_000} seconds` : `${ms / 60_000} minutes`;
    const late: LlmFailure = { kind: 'unreadable', message: `no answer in ${limit}` };
    const timer = setTimeout(() => stop(failed(late)), call.timeoutMs);
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const tooLarge = (): void =>
      stop(failed({ kind: 'request', message: 'the answer of claude is too large' }));
    const out = capture(child.stdout, tooLarge);
    const err = capture(child.stderr, tooLarge);
    child.on('error', (error) => stop(startFailure(error)));
    child.on('close', (code) => {
      if (done) return;
      done = true;
      finish(call.read(out(), err(), code));
    });
    // claude can exit before it reads the whole prompt; its answer still decides.
    child.stdin?.on('error', (error) =>
      log.debug('claude-code: stdin closed early', errorFields(error)),
    );
    child.stdin?.end(request.prompt);
  });
}

function usageOf(answer: JsonObject): LlmUsage | undefined {
  const usage = answer.usage;
  if (!isJsonObject(usage)) return undefined;
  const count = (key: string): number | undefined =>
    Number.isInteger(usage[key]) ? Number(usage[key]) : undefined;
  const input = count('input_tokens');
  const output = count('output_tokens');
  if (input === undefined || output === undefined) return undefined;
  const cached =
    (count('cache_creation_input_tokens') ?? 0) + (count('cache_read_input_tokens') ?? 0);
  return { inputTokens: input + cached, outputTokens: output };
}

/** The reply for a result object, or undefined when its form is not one hippo knows. */
function replyOf(answer: JsonObject): LlmReply | undefined {
  const text = isJsonString(answer.result) ? answer.result : undefined;
  if (answer.is_error === true) {
    if (answer.stop_reason === 'refusal' || text?.includes('/legal/aup')) {
      return failed({ kind: 'empty' });
    }
    return failed({
      kind: 'request',
      message: detail(text ?? 'claude reported an error with no text'),
    });
  }
  if (text === undefined) return undefined;
  // Not `empty`: that kind means a content refusal here.
  if (text.trim() === '') {
    return failed({ kind: 'unreadable', message: 'claude answered with no text' });
  }
  return { ok: true, text };
}

function readAnswer(stdout: string, stderr: string, code: number | null): LlmReply {
  const parsed = tryParseJson(stdout);
  // With the user setting `verbose`, claude prints a list of events that holds the result.
  const answer = Array.isArray(parsed)
    ? parsed.find((item) => isJsonObject(item) && item.type === 'result')
    : parsed;
  const reply = isJsonObject(answer) && answer.type === 'result' ? replyOf(answer) : undefined;
  if (!isJsonObject(answer) || reply === undefined) {
    const exit = code === null ? 'no exit code' : `exit code ${code}`;
    const message = `claude gave no answer that hippo knows (${exit}): ${detail(stderr)}`;
    return failed({ kind: 'request', message });
  }
  const usage = usageOf(answer);
  return usage === undefined ? reply : { ...reply, usage };
}
