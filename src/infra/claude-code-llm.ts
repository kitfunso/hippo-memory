// The Llm port over the user's own `claude -p`: the prompt goes in on stdin, one JSON result comes out.
// hippo never reads a login: claude uses whatever the user set up.

import { truncateCodePointSafe } from '../base/util/code-point-cut.js';
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { Llm, LlmFailure, LlmReply, LlmRequest, LlmUsage } from '../base/ports/llm.js';
import { processEnv } from '../base/util/env.js';
import { isJsonObject, isJsonString, tryParseJson, type JsonObject } from '../base/util/json.js';
import { MAX_REPLY_BYTES } from '../base/util/limits.js';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { redactSecretsStrict } from '../base/util/secret-detect.js';
import { killTree } from '../host/kill-tree.js';
import { spawnArgv } from '../host/spawn-argv.js';

const TIMEOUT_MS = 7 * 60_000;
const DETAIL_CHARS = 300;

export interface ClaudeCodeOptions {
  readonly system: string;
  /** The folder claude starts in, so it decides which project settings claude can see. */
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
}

/** An Llm that starts `claude` from PATH once per call; the model and effort are pinned by flags,
 * so a request's `model` and `maxTokens` are not used. */
export function claudeCodeLlm(options: ClaudeCodeOptions): Llm {
  return { send: (request) => sendPrint(options, request) };
}

function printArgv(system: string): string[] {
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
    'user',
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

async function sendPrint(options: ClaudeCodeOptions, request: LlmRequest): Promise<LlmReply> {
  if (request.signal?.aborted) return stopped();
  let child: ChildProcess;
  try {
    child = spawnArgv(printArgv(options.system), {
      cwd: options.cwd,
      env: {
        ...processEnv(),
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    return startFailure(err instanceof Error ? err : new Error(errorMessage(err)));
  }
  return watch(child, request, options.timeoutMs ?? TIMEOUT_MS);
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

function watch(child: ChildProcess, request: LlmRequest, timeoutMs: number): Promise<LlmReply> {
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
    const late: LlmFailure = { kind: 'unreadable', message: 'no answer in 7 minutes' };
    const timer = setTimeout(() => stop(failed(late)), timeoutMs);
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const tooLarge = (): void =>
      stop(failed({ kind: 'request', message: 'the answer of claude is too large' }));
    const out = capture(child.stdout, tooLarge);
    const err = capture(child.stderr, tooLarge);
    child.on('error', (error) => stop(startFailure(error)));
    child.on('close', (code) => {
      if (done) return;
      done = true;
      finish(readAnswer(out(), err(), code));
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
