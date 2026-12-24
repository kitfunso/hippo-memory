// Finds the transcript of the Codex session a `hippo codex-run` started, in Codex's sessions
// folder.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isJsonObjectLiteral,
  isJsonString,
  parseJson,
  tryParseJson,
} from '../../base/util/json.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { isSameFolder } from '../../host/project-identity.js';

export interface CodexSessionTranscriptOptions {
  codexHome: string;
  historyPath: string;
  startOffsetBytes: number;
  startedAtMs: number;
  /** The folder of the window that closed. */
  cwd: string;
}

function collectFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

/** Each session id in the history lines `delta` holds once, in first-seen order; `historyPath`
 * only names the file in a warning. */
function codexSessionIds(delta: string, historyPath: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const line of delta.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = parseJson(line);
      const sessionId = isJsonObjectLiteral(parsed) ? parsed.session_id : undefined;
      if (isJsonString(sessionId) && sessionId && !seen.has(sessionId)) {
        seen.add(sessionId);
        ordered.push(sessionId);
      }
    } catch (err) {
      log.warn(
        `codex history ${historyPath}: skipped a malformed JSONL line (${errorMessage(err)})`,
        errorFields(err),
      );
    }
  }
  return ordered;
}

function readCodexSessionIdsFromHistoryDelta(
  historyPath: string,
  startOffsetBytes: number,
): string[] {
  if (!fs.existsSync(historyPath)) return [];
  const raw = fs.readFileSync(historyPath);
  if (startOffsetBytes >= raw.length) return [];
  return codexSessionIds(raw.subarray(startOffsetBytes).toString('utf8'), historyPath);
}

function findCodexTranscriptBySessionId(sessionsDir: string, sessionId: string): string | null {
  const matches = collectFiles(sessionsDir).filter(
    (filePath) => filePath.endsWith('.jsonl') && filePath.includes(sessionId),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return matches[0];
}

function codexTranscriptsSince(sessionsDir: string, startedAtMs: number): string[] {
  return collectFiles(sessionsDir).filter(
    (filePath) => filePath.endsWith('.jsonl') && fs.statSync(filePath).mtimeMs >= startedAtMs,
  );
}

/** Whether the rollout's first line, its session_meta, says the session started in `cwd`. */
function startedIn(rollout: string, cwd: string): boolean {
  const meta = tryParseJson(fs.readFileSync(rollout, 'utf8').split('\n', 1)[0]);
  if (!isJsonObjectLiteral(meta) || meta.type !== 'session_meta') return false;
  const own = isJsonObjectLiteral(meta.payload) ? meta.payload.cwd : undefined;
  return isJsonString(own) && isSameFolder(own, cwd);
}

export function resolveCodexSessionTranscript(
  options: CodexSessionTranscriptOptions,
): string | null {
  const { codexHome, historyPath, startOffsetBytes, startedAtMs, cwd } = options;
  const sessionsDir = path.join(codexHome, 'sessions');
  // Every Codex window writes to one history and sessions folder, so keep this folder's only.
  const typed = readCodexSessionIdsFromHistoryDelta(historyPath, startOffsetBytes)
    .map((sessionId) => findCodexTranscriptBySessionId(sessionsDir, sessionId))
    .filter((transcript) => transcript !== null)
    .filter((transcript) => startedIn(transcript, cwd));
  const own =
    typed.length > 0
      ? typed
      : codexTranscriptsSince(sessionsDir, startedAtMs).filter((file) => startedIn(file, cwd));
  // Two from one folder cannot be told apart, and one may belong to a window that is still open.
  return own.length === 1 ? own[0] : null;
}
