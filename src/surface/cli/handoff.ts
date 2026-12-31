// `hippo handoff`: write and read the note one session leaves for the next.

import { cliStore } from './api-context.js';
import {
  isHandoffOutcome,
  formatHandoffEvidenceLine,
  isOwnTranscriptHandoff,
  type HandoffOutcome,
  type SessionHandoff,
} from '../../base/session/handoff.js';
import { chatSessionId } from '../../base/util/env.js';
import { collectHandoffEvidence } from '../capture/handoff-evidence.js';
import { requireInit } from './shared.js';
import { printHandoff } from './print.js';
import {
  type CliFlags,
  boolFlag,
  parsePositiveId,
  repeatedFlag,
  stringFlagOrExit,
  type CommandContext,
  hasFlag,
  stringFlag,
} from './flag-values.js';
import { fail } from './exit.js';

const HANDOFF_CREATE_USAGE =
  'Usage: hippo handoff create --summary "..." [--next "..."] [--session <id>] [--task <id>] [--artifact <path>...] ' +
  '[--constraint <text>...] [--outcome <success|failure|partial>] [--target-runtime <name>] [--card-id <id>] ' +
  '[--tests <pass|fail|unknown>]';

async function handoffCreate(hippoRoot: string, tenantId: string, flags: CliFlags): Promise<void> {
  const summary = stringFlagOrExit(flags, 'summary') ?? '';
  if (!summary) {
    fail(HANDOFF_CREATE_USAGE);
  }

  // Loaded here, so no other command pays for the hook files at start.
  const { hostSessionId } = await import('./hook-runtime.js');
  const handoff = handoffFromFlags(flags, summary, handoffOutcomeFlag(flags), hostSessionId());
  printCreatedHandoff(
    await cliStore(hippoRoot).sessions.save(tenantId, 'handoff', { handoff }, null),
  );
}

function handoffOutcomeFlag(flags: CliFlags): HandoffOutcome | undefined {
  const outcomeRaw = stringFlag(flags, 'outcome');
  if (hasFlag(flags, 'outcome') && !isHandoffOutcome(outcomeRaw)) {
    // A bare --outcome parses as true, and the message has always echoed it.
    fail(`Invalid outcome: "${outcomeRaw ?? 'true'}". Must be one of: success, failure, partial.`);
  }
  // SAFETY: isHandoffOutcome above already refused any non-matching value.
  return outcomeRaw as HandoffOutcome | undefined;
}

function handoffFromFlags(
  flags: CliFlags,
  summary: string,
  outcome: HandoffOutcome | undefined,
  hostId: string | undefined,
): Omit<SessionHandoff, 'updatedAt'> {
  const named = stringFlagOrExit(flags, 'session') ?? stringFlagOrExit(flags, 'id');
  // Under the host's own id, the session end keeps this handoff instead of writing over it.
  const sessionId = (named ?? hostId ?? '') || `fallback-${Date.now()}-${process.pid}`;
  const nextAction = stringFlagOrExit(flags, 'next') || undefined;
  const taskId = stringFlagOrExit(flags, 'task') || undefined;
  const artifacts = repeatedFlag(flags, 'artifact');
  const constraints = repeatedFlag(flags, 'constraint');
  const targetRuntime = stringFlagOrExit(flags, 'target-runtime') || undefined;
  const cardId = stringFlagOrExit(flags, 'card-id') || undefined;
  const testStatus = stringFlagOrExit(flags, 'tests') ?? '';
  const evidence = collectHandoffEvidence(
    process.cwd(),
    testStatus === 'pass' || testStatus === 'fail' ? testStatus : 'unknown',
  );

  return {
    version: 1,
    sessionId,
    repoRoot: process.cwd(),
    taskId,
    summary,
    nextAction,
    artifacts,
    constraints,
    evidence,
    outcome,
    targetRuntime,
    cardId,
  };
}

function printCreatedHandoff(handoff: SessionHandoff): void {
  console.log(`Created session handoff for session ${handoff.sessionId}`);
  console.log(`   Summary: ${handoff.summary}`);
  if (handoff.nextAction) console.log(`   Next: ${handoff.nextAction}`);
  if (handoff.artifacts && handoff.artifacts.length > 0) {
    console.log(`   Artifacts: ${handoff.artifacts.join(', ')}`);
  }
  if (handoff.constraints && handoff.constraints.length > 0) {
    console.log(`   Constraints: ${handoff.constraints.join(', ')}`);
  }
  if (handoff.outcome) console.log(`   Outcome: ${handoff.outcome}`);
  if (handoff.targetRuntime) console.log(`   Target runtime: ${handoff.targetRuntime}`);
  if (handoff.cardId) console.log(`   Card: ${handoff.cardId}`);
  if (handoff.evidence) console.log(`   Evidence: ${formatHandoffEvidenceLine(handoff.evidence)}`);
}

/** The newest handoff, or that of `sessionId`. With no id, a chat's own transcript handoff gives way
 * to the newest one of another chat, when there is one. */
export async function latestHandoffForChat(
  hippoRoot: string,
  tenantId: string,
  sessionId: string | null,
): Promise<SessionHandoff | null> {
  const { sessions } = cliStore(hippoRoot);
  const newest = await sessions.read(tenantId, 'handoff', { sessionId }, null);
  const chat = chatSessionId();
  if (sessionId !== null || !newest || !isOwnTranscriptHandoff(newest, chat)) return newest;
  const other = { sessionId: null, excludeSessionId: chat };
  return (await sessions.read(tenantId, 'handoff', other, null)) ?? newest;
}

async function handoffLatest(hippoRoot: string, tenantId: string, flags: CliFlags): Promise<void> {
  const sessionId =
    (stringFlagOrExit(flags, 'session') ?? stringFlagOrExit(flags, 'id') ?? '') || undefined;
  const handoff = await latestHandoffForChat(hippoRoot, tenantId, sessionId ?? null);

  if (!handoff) {
    if (boolFlag(flags, 'json')) {
      console.log(JSON.stringify({ handoff: null }));
    } else {
      console.log('No session handoff found.');
    }
    return;
  }

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ handoff }, null, 2));
    return;
  }

  printHandoff(handoff);
}

async function handoffShow(
  hippoRoot: string,
  tenantId: string,
  args: string[],
  flags: CliFlags,
): Promise<void> {
  const idArg = args[1];
  if (!idArg) {
    fail('Usage: hippo handoff show <id> [--json]');
  }

  const handoffId = parsePositiveId(idArg, 'handoff');

  const handoff = await cliStore(hippoRoot).sessions.read(tenantId, 'handoff', { id: handoffId });

  if (!handoff) {
    if (boolFlag(flags, 'json')) {
      console.log(JSON.stringify({ handoff: null }));
    } else {
      console.log(`No handoff found with ID ${handoffId}.`);
    }
    return;
  }

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ handoff }, null, 2));
    return;
  }

  printHandoff(handoff);
}

export async function handleHandoff({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  requireInit(hippoRoot);

  const subcommand = args[0] ?? 'latest';
  if (subcommand === 'create') return handoffCreate(hippoRoot, tenantId, flags);
  if (subcommand === 'latest') return handoffLatest(hippoRoot, tenantId, flags);
  if (subcommand === 'show') return handoffShow(hippoRoot, tenantId, args, flags);

  fail('Usage: hippo handoff <create|latest|show>');
}
