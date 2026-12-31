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
import { firstLine } from './codex-rollout.js';

export interface CodexSessionTranscriptOptions {
  codexHome: string;
  historyPath: string;
  startOffsetBytes: number;
  startedAtMs: number;
  /** The folder of the window that closed. */
  cwd: string;
}

interface SessionFile {
  readonly path: string;
  readonly mtimeMs: number;
}

/** Every chat file under `dir`, the last changed first. */
function sessionFiles(dir: string): SessionFile[] {
  if (!fs.existsSync(dir)) return [];
  const out: SessionFile[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && full.endsWith('.jsonl')) {
        out.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs });
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Each session id in the history lines `delta` holds once, in the order of its last line; `historyPath`
 * only names the file in a warning. */
function codexSessionIds(delta: string, historyPath: string): string[] {
  const seen = new Set<string>();
  for (const line of delta.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = parseJson(line);
      const sessionId = isJsonObjectLiteral(parsed) ? parsed.session_id : undefined;
      if (isJsonString(sessionId) && sessionId) {
        // Re-added, so a Set's order follows each session's last line.
        seen.delete(sessionId);
        seen.add(sessionId);
      }
    } catch (err) {
      log.warn(
        `codex history ${historyPath}: skipped a malformed JSONL line (${errorMessage(err)})`,
        errorFields(err),
      );
    }
  }
  return [...seen];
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

/** Whether the rollout's first line, its session_meta, says the session started in `cwd`. */
function startedIn(rollout: string, cwd: string): boolean {
  const meta = tryParseJson(firstLine(rollout) ?? '');
  if (!isJsonObjectLiteral(meta) || meta.type !== 'session_meta') return false;
  const own = isJsonObjectLiteral(meta.payload) ? meta.payload.cwd : undefined;
  return isJsonString(own) && isSameFolder(own, cwd);
}

export function resolveCodexSessionTranscript(
  options: CodexSessionTranscriptOptions,
): string | null {
  const { codexHome, historyPath, startOffsetBytes, startedAtMs, cwd } = options;
  const files = sessionFiles(path.join(codexHome, 'sessions'));
  // Kept, so the search by time does not read a chat that the history named a second time.
  const refused = new Set<SessionFile>();
  const isOwn = (file: SessionFile): boolean => {
    if (refused.has(file)) return false;
    if (startedIn(file.path, cwd)) return true;
    refused.add(file);
    return false;
  };
  // Every Codex window writes to one history and sessions folder, so keep this folder's only.
  for (const sessionId of readCodexSessionIdsFromHistoryDelta(
    historyPath,
    startOffsetBytes,
  ).reverse()) {
    const named = files.find((file) => file.path.includes(sessionId));
    if (named && isOwn(named)) return named.path;
  }
  return files.find((file) => file.mtimeMs >= startedAtMs && isOwn(file))?.path ?? null;
}
