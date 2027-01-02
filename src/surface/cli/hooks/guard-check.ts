// Only an alarm of a guard or a match of a rule check can interrupt the end of a turn.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeNoteFolders } from '../../../api/agent-memories.js';
import { isSubagentPayload } from '../../../base/util/hook-payload.js';
import { answerOf, openQuestion, type GuardEvent } from '../../../base/guards/guard-log.js';
import type { TurnFile, TurnWork } from '../../../base/guards/turn-work.js';
import { envCaptureScripted, envClaudeProjectDir } from '../../../base/util/env.js';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../../../base/util/json.js';
import { errorClassFields, log } from '../../../base/util/log.js';
import { splitFrontmatter } from '../../../domain/agent-memories/files.js';
import { processGit } from '../../../infra/git-runner.js';
import {
  guardFiles,
  guardFolderKey,
  needsCheck,
  type GuardEntry,
  type GuardFiles,
} from '../../../infra/guards/guard-files.js';
import { runGuards } from '../../../infra/guards/guard-sandbox.js';
import { gitFolderAbove, readTurn, withRepoWork, type Turn } from '../../capture/turn-reader.js';
import { cliMachine } from '../api-context.js';
import { cliGlobalRoot } from '../cli-global.js';
import type { CommandContext } from '../flag-values.js';
import { questionText } from '../guard-text.js';
import { canSendGuard } from '../hook-runtime.js';
import { readHookStdin } from '../stdin.js';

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
  if (!isJsonObjectLiteral(payload) || isSubagentPayload(text)) return undefined;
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
  const files = guardFiles(cliGlobalRoot());
  const turn = readTurn(payload.transcript);
  if (!turn || (turn.isScripted && !envCaptureScripted())) return undefined;
  let events: readonly GuardEvent[] = files.events();
  const open = openQuestion(events, payload.session, turn.start);
  if (open) {
    const answered = eventOf({ session: payload.session, turn }, open.guard);
    const answer: GuardEvent = { ...answered, kind: answerOf(payload.reply || turn.work.reply) };
    files.append(answer);
    events = [...events, answer];
  }
  const guards = files.enabled() ? files.list(events) : [];
  return { ...payload, turn, files, events, guards };
}

const sentThisTurn = (stop: Stop): GuardEvent[] =>
  stop.events.filter(
    (e) => e.kind === 'asked' && e.session === stop.session && e.turn === stop.turn.start,
  );

/** No more questions in this turn: the limit is reached, or a guard was requested in it. After a
 * request the turn holds the new guard's source, which an older guard or check could alarm on. */
function isMuted(stop: Stop): boolean {
  const start = Date.parse(stop.turn.start);
  return (
    sentThisTurn(stop).length >= MAX_PER_TURN ||
    stop.events.some(
      (e) => e.kind === 'request' && e.session === stop.session && Date.parse(e.at) >= start,
    )
  );
}

/** The live guards of this session's note folders that may still ask in this turn, in id order. */
function guardsToRun(stop: Stop) {
  const asked = sentThisTurn(stop);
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
  const [first] = sentThisTurn(stop)
    .map((e) => e.at)
    .sort();
  return first === undefined ? stop.reply || reply : stop.turn.replyBefore(first);
}

/** The question for the first alarm of the guards that may run. */
async function questionFor(stop: Stop): Promise<Ask | undefined> {
  const guards = guardsToRun(stop);
  if (guards.length === 0) return undefined;
  let textless = false;
  const outcomes = await runGuards(guards, async () => {
    const work = await withRepoWork(stop.turn, processGit);
    const files = work.files.map(fromRepoTop);
    textless = files.some((f) => f.status !== 'D' && f.after === null);
    return { ...work, files, reply: replyFor(stop, work) };
  });
  // Silence must not read as "all fine": doctor counts these, and the edit goes on untouched.
  if (textless || [...outcomes.values()].some((o) => 'fault' in o)) {
    stop.files.append({ ...eventOf(stop, ''), kind: 'unread' });
  }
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

/** The question of a rule check, with what its run adds to the log. A fault here, such as a
 * project's settings file that does not parse, must leave the code guards to ask. */
async function checkQuestion(stop: Stop, { tenantId }: CommandContext): Promise<Ask | undefined> {
  // Loaded here and in `syncWhenIdle`, so that the hook starts no slower without them.
  const { runTurnChecks } = await import('./turn-checks.js');
  const reply = replyFor(stop, stop.turn.work);
  const { ask, faults } = await runTurnChecks({ ...stop, tenantId, reply });
  for (const { guard, kind } of faults) {
    if (kind !== 'request') stop.files.append({ ...eventOf(stop, guard), kind });
  }
  return ask && { event: { ...eventOf(stop, ask.id), kind: 'asked' }, reason: ask.reason };
}

async function send(stop: Stop, ask: Ask, context: CommandContext): Promise<void> {
  if (!(await canSendGuard(stop.session, context))) return;
  stop.files.append(ask.event);
  process.stdout.write(JSON.stringify({ decision: 'block', reason: ask.reason }));
}

/** Takes the Stop entry out once nothing is left to run. */
async function syncWhenIdle(stop: Stop): Promise<void> {
  if (needsCheck(stop.guards)) return;
  try {
    const { runnableChecks } = await import('../checks-live.js');
    if (runnableChecks(cliGlobalRoot(), stop.events).length > 0) return;
    const { syncGuardHook } = await import('../guard-hook.js');
    await syncGuardHook();
  } catch (err) {
    log.debug('guard hook sync skipped', errorClassFields(err));
  }
}

export async function handleGuardCheck(context: CommandContext): Promise<void> {
  try {
    const payload = payloadOf((await readHookStdin()).text);
    const stop = payload && readStop(payload);
    if (!stop) return;
    await syncWhenIdle(stop);
    if (isMuted(stop)) return;
    // Rule checks first: they start no process unless one reads files or commits.
    const checked = await checkQuestion(stop, context).catch((err: Error) => {
      log.warn('rule checks skipped', errorClassFields(err));
      return undefined;
    });
    const ask = checked ?? (await questionFor(stop));
    if (ask) await send(stop, ask, context);
  } catch (err) {
    // The class only: a message can quote a turn or a note, and a fault must never stop the agent.
    log.warn('guard-check skipped', errorClassFields(err));
  }
}
