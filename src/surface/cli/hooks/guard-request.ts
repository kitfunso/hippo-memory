import * as fs from 'node:fs';
import { envCaptureScripted } from '../../../base/util/env.js';
import { hookPayloadSessionId, isSubagentPayload } from '../../../base/util/hook-payload.js';
import { noteType, splitFrontmatter } from '../../../domain/agent-memories/files.js';
import { guardFiles, guardId, noteHash } from '../../../infra/guards/guard-files.js';
import { readTurn } from '../../capture/turn-reader.js';
import { cliGlobalRoot } from '../cli-global.js';
import type { CommandContext } from '../flag-values.js';
import { requestText } from '../guard-text.js';
import { canSendGuard } from '../hook-runtime.js';

/** A feedback edit can need a guard before there is anything for Stop to check. */
export async function requestFor(
  file: string,
  transcript: string,
  input: string | undefined,
  context: CommandContext,
): Promise<void> {
  const files = guardFiles(cliGlobalRoot());
  if (!files.enabled()) return;
  const raw = fs.readFileSync(file, 'utf8');
  const { yaml, body } = splitFrontmatter(raw);
  if (yaml === null || noteType(yaml) !== 'feedback') return;
  const session = hookPayloadSessionId(input);
  if (!session || isSubagentPayload(input)) return;
  const latest = readTurn(transcript);
  if (latest?.isScripted && !envCaptureScripted()) return;
  // The transcript can lag the first write. Only the per-turn limit needs its start.
  const turn = latest?.start ?? '';
  const events = files.events();
  const requests = events.filter((e) => e.kind === 'request');
  if (requests.filter((e) => e.session === session && e.turn === turn).length >= 3) return;
  const id = guardId(file);
  const hash = noteHash(raw);
  if (requests.some((e) => e.guard === id && e.hash === hash)) return;
  const guard = files.list(events).find((g) => g.id === id);
  if (guard && guard.state !== 'changed' && guard.state !== 'damaged') return;
  if (!(await canSendGuard(session, context))) return;
  const old = guard?.state === 'changed' ? { code: guard.code, file: files.fileOf(id) } : undefined;
  const additionalContext = requestText(file, body.trim(), old);
  files.append({ kind: 'request', guard: id, hash, session, turn, at: new Date().toISOString() });
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }),
  );
}
