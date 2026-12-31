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
import { errorCode, errorMessage, log, errorFields, type LineLog } from '../../base/util/log.js';
import { isSameFolder } from '../../host/project-identity.js';
import { firstLine } from './codex-rollout.js';

export interface CodexSessionTranscriptOptions {
  codexHome: string;
  historyPath: string;
  startOffsetBytes: number;
  startedAtMs: number;
  /** The folder of the window that closed. */
  cwd: string;
  /** Told of each chat file or folder that cannot be read and so is passed over. */
  log?: LineLog;
}

interface SessionFile {
  readonly path: string;
  readonly mtimeMs: number;
}

/** What `read` gives; null for a file or folder that cannot be read, so the search takes the next. */
function orSkip<T>(file: string, skipped: LineLog, read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    // Another window can delete its chat after the listing.
    if (errorCode(err) === 'ENOENT') return null;
    const line = `codex sessions: skipped ${file}: ${errorMessage(err)}`;
    skipped(line, { fields: errorFields(err) });
    return null;
  }
}

/** Every chat file under `dir`, the last changed first. */
function sessionFiles(dir: string, skipped: LineLog): SessionFile[] {
  const out: SessionFile[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    const entries = orSkip(current, skipped, () =>
      fs.readdirSync(current, { withFileTypes: true }),
    );
    for (const entry of entries ?? []) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && full.endsWith('.jsonl')) {
        const stat = orSkip(full, skipped, () => fs.statSync(full));
        if (stat) out.push({ path: full, mtimeMs: stat.mtimeMs });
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
function startedIn(rollout: string, cwd: string, skipped: LineLog): boolean {
  const meta = tryParseJson(orSkip(rollout, skipped, () => firstLine(rollout)) ?? '');
  if (!isJsonObjectLiteral(meta) || meta.type !== 'session_meta') return false;
  const own = isJsonObjectLiteral(meta.payload) ? meta.payload.cwd : undefined;
  return isJsonString(own) && isSameFolder(own, cwd);
}

export function resolveCodexSessionTranscript(
  options: CodexSessionTranscriptOptions,
): string | null {
  const { codexHome, historyPath, startOffsetBytes, startedAtMs, cwd } = options;
  const skipped = options.log ?? ((line, opts) => log.warn(line, opts?.fields));
  const files = sessionFiles(path.join(codexHome, 'sessions'), skipped);
  // Kept, so the search by time does not read a chat that the history named a second time.
  const refused = new Set<SessionFile>();
  const isOwn = (file: SessionFile): boolean => {
    if (refused.has(file)) return false;
    if (startedIn(file.path, cwd, skipped)) return true;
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
