// The Stop hook of the guards: asks the agent once about one alarm of the turn, or for a guard of a
// note the turn wrote. Every path exits 0.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeNoteFolders, isClaudeMemoryNote } from '../../../api/agent-memories.js';
import { ledgerHome } from '../../../api/ledger-db.js';
import { answerOf, openQuestion, type GuardEvent } from '../../../base/guards/guard-log.js';
import type { TurnFile, TurnWork } from '../../../base/guards/turn-work.js';
import { envCaptureScripted, envClaudeProjectDir } from '../../../base/util/env.js';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../../../base/util/json.js';
import { errorClassFields, log } from '../../../base/util/log.js';
import { noteType, splitFrontmatter } from '../../../domain/agent-memories/files.js';
import { processGit } from '../../../infra/git-runner.js';
import {
  guardFiles,
  guardFolderKey,
  guardId,
  noteHash,
  type GuardEntry,
  type GuardFiles,
} from '../../../infra/guards/guard-files.js';
import { runGuards } from '../../../infra/guards/guard-sandbox.js';
import { gitFolderAbove, readTurn, withRepoWork, type Turn } from '../../capture/turn-reader.js';
import { cliHookRequest, cliLedgerReach, cliMachine } from '../api-context.js';
import { cliGlobalRoot } from '../cli-global.js';
import type { CommandContext } from '../flag-values.js';
import { questionText, requestText } from '../guard-text.js';
import { hookStoreRoot, inPilotHoldout } from '../hook-runtime.js';
import { readHookStdin } from '../stdin.js';

/** The most questions, and the most requests, in one turn. */
const MAX_PER_TURN = 3;

interface StopPayload {
  readonly session: string;
  readonly transcript: string;
  readonly cwd: string | undefined;
  readonly reply: string;
}

interface Stop extends StopPayload {
  readonly turn: Turn;
  readonly files: GuardFiles;
  /** The whole log, the answer of this stop included. */
  readonly events: readonly GuardEvent[];
  readonly guards: readonly GuardEntry[];
}

/** One text for the agent and the event that says it was sent. */
interface Ask {
  readonly event: GuardEvent;
  readonly reason: string;
}

/** Undefined for a payload hippo does not act on, a sub-agent's included. */
function payloadOf(text: string | undefined): StopPayload | undefined {
  const payload = tryParseJson((text ?? '').trim());
  if (!isJsonObjectLiteral(payload) || payload.agent_id !== undefined) return undefined;
  const { session_id: session, transcript_path: transcript, cwd } = payload;
  const reply = payload.last_assistant_message;
  if (!isJsonString(session) || !session || !isJsonString(transcript)) return undefined;
  return {
    session,
    transcript,
    cwd: isJsonString(cwd) ? cwd : undefined,
    reply: isJsonString(reply) ? reply : '',
  };
}

const eventOf = (stop: Pick<Stop, 'session' | 'turn'>, guard: string) => ({
  at: new Date().toISOString(),
  guard,
  session: stop.session,
  turn: stop.turn.start,
});

/** Reads the turn and the log, and logs the answer when this turn has an open question. */
function readStop(payload: StopPayload): Stop | undefined {
  const turn = readTurn(payload.transcript);
  if (!turn || (turn.isScripted && !envCaptureScripted())) return undefined;
  const files = guardFiles(cliGlobalRoot());
  let events: readonly GuardEvent[] = files.events();
  const open = openQuestion(events, payload.session, turn.start);
  if (open) {
    const answered = eventOf({ session: payload.session, turn }, open.guard);
    const answer: GuardEvent = { ...answered, kind: answerOf(payload.reply || turn.work.reply) };
    files.append(answer);
    events = [...events, answer];
  }
  return { ...payload, turn, files, events, guards: files.list(events) };
}

const sentThisTurn = (stop: Stop, kind: 'asked' | 'request'): GuardEvent[] =>
  stop.events.filter(
    (e) => e.kind === kind && e.session === stop.session && e.turn === stop.turn.start,
  );

/** The live guards of this session's note folders that may still ask in this turn, in id order. */
function guardsToRun(stop: Stop) {
  const asked = sentThisTurn(stop, 'asked');
  if (asked.length >= MAX_PER_TURN) return [];
  // After a request the turn holds the new guard's source, which an older guard could alarm on.
  if (sentThisTurn(stop, 'request').length > 0) return [];
  const start = Date.parse(stop.turn.start);
  const ready = stop.guards.flatMap((g) =>
    g.state === 'live' &&
    Date.parse(g.record.created) <= start &&
    !asked.some((e) => e.guard === g.id)
      ? [g]
      : [],
  );
  // Folders last: finding them can call git.
  if (ready.length === 0) return [];
  const projectRoot = envClaudeProjectDir() ?? stop.cwd;
  const wanted = ready.map((g) => guardFolderKey(path.dirname(g.record.note)));
  const folders = new Set<string>();
  for (const folder of claudeNoteFolders({ ...cliMachine(), projectRoot })) {
    folders.add(guardFolderKey(folder));
    if (wanted.every((key) => folders.has(key))) break;
  }
  return ready.filter((_, i) => folders.has(wanted[i]));
}

const noteText = (raw: string): string => splitFrontmatter(raw).body.trim();

/** The file with its path from the top of its repo, the form the guards were proved on. */
function fromRepoTop(file: TurnFile): TurnFile {
  const top = gitFolderAbove(path.dirname(file.path));
  if (top === undefined) return file;
  return { ...file, path: path.relative(top, file.path).replaceAll('\\', '/') };
}

/** After a question, the agent's last text answers hippo, not the developer. */
function replyFor(stop: Stop, { reply }: TurnWork): string {
  const [first] = sentThisTurn(stop, 'asked')
    .map((e) => e.at)
    .sort();
  return first === undefined ? stop.reply || reply : stop.turn.replyBefore(first);
}

/** The question for the first alarm of the guards that may run. */
async function questionFor(stop: Stop): Promise<Ask | undefined> {
  const guards = guardsToRun(stop);
  if (guards.length === 0) return undefined;
  const outcomes = await runGuards(guards, () => {
    const work = withRepoWork(stop.turn, processGit);
    const files = work.files.map(fromRepoTop);
    return { ...work, files, reply: replyFor(stop, work) };
  });
  let ask: Ask | undefined;
  for (const { id, record } of guards) {
    const outcome = outcomes.get(id);
    if (outcome && 'fault' in outcome) log.warn(`guard ${id}: fault ${outcome.fault}`);
    else if (!ask && outcome && outcome.messages.length > 0) {
      const note = noteText(fs.readFileSync(record.note, 'utf8'));
      ask = {
        event: { ...eventOf(stop, id), kind: 'asked' },
        reason: questionText(outcome.messages, note),
      };
    }
  }
  return ask;
}

/** The request for the first feedback note of the turn that needs a guard and was not asked for. */
function requestFor(stop: Stop): Ask | undefined {
  if (sentThisTurn(stop, 'request').length >= MAX_PER_TURN) return undefined;
  const written = stop.turn.work.files.filter((f) => f.path.endsWith('.md'));
  for (const { path: file } of written) {
    if (!isClaudeMemoryNote(file, cliMachine()) || !fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    const { yaml } = splitFrontmatter(raw);
    if (yaml === null || noteType(yaml) !== 'feedback') continue;
    const id = guardId(file);
    const guard = stop.guards.find((g) => g.id === id);
    if (guard && guard.state !== 'changed') continue;
    const hash = noteHash(raw);
    if (stop.events.some((e) => e.kind === 'request' && e.guard === id && e.hash === hash)) {
      continue;
    }
    return {
      event: { ...eventOf(stop, id), kind: 'request', hash },
      reason: requestText(file, noteText(raw), guard?.state === 'changed' ? guard.code : undefined),
    };
  }
  return undefined;
}

/** Logs the event and then prints the text; a held-out session or a busy store gets neither. */
async function send(stop: Stop, ask: Ask, { hippoRoot, tenantId }: CommandContext): Promise<void> {
  const held = await cliHookRequest(async () => {
    const root = hookStoreRoot(hippoRoot);
    // The arm read falls back to a hash on a busy store; this read rejects, so the stop sends nothing.
    await ledgerHome(cliLedgerReach(root))?.ledger.emittedBlocks?.(tenantId, stop.session);
    return inPilotHoldout(root, tenantId, stop.session, { write: false });
  });
  if (held !== false) return;
  stop.files.append(ask.event);
  process.stdout.write(JSON.stringify({ decision: 'block', reason: ask.reason }));
}

export async function handleGuardCheck(context: CommandContext): Promise<void> {
  try {
    const payload = payloadOf((await readHookStdin()).text);
    const stop = payload && readStop(payload);
    if (!stop) return;
    const ask = (await questionFor(stop)) ?? requestFor(stop);
    if (ask) await send(stop, ask, context);
  } catch (err) {
    // The class only: a message can quote a turn or a note, and a fault must never stop the agent.
    log.warn('guard-check skipped', errorClassFields(err));
  }
}
