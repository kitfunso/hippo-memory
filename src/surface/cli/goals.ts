// `hippo goal`: the per-session goal stack that recall boosts.

import { envHippoSessionId } from '../../base/util/env.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import * as api from '../../api/index.js';
import { cliApiContext } from './api-context.js';
import { printError } from './output.js';
import { sanitizeLogMessage } from '../../base/util/log.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  flagValueless,
  stringFlag,
  stringFlagOrExit,
} from './flag-values.js';
import { fail } from './exit.js';
import { requireInit } from './shared.js';
import type { PolicyType } from '../../base/ports/store/types.js';

// `hippo goal <push|list|complete|suspend|resume>`

const GOAL_POLICY_TYPES: ReadonlyArray<PolicyType> = [
  'schema-fit-biased',
  'error-prioritized',
  'recency-first',
  'hybrid',
];

function isGoalPolicyType(value: string): value is PolicyType {
  return GOAL_POLICY_TYPES.some((type) => type === value);
}

const goalTenant = (flags: CliFlags, defaultTenantId: string): string =>
  (stringFlagOrExit(flags, 'tenant-id') ?? defaultTenantId).trim() || DEFAULT_TENANT_ID;

/** Prints "ok" only when the goal moved, so a mistyped id does not leave the goal as it was. */
function sayMoved(moved: boolean, state: string, id: string, tenantId: string): void {
  if (!moved) {
    fail(
      `No ${state} goal ${id} in tenant "${tenantId}". Nothing was changed. See: hippo goal list --all`,
    );
  }
  console.log('ok');
}

function resolveGoalSession(flags: CliFlags, defaultTenantId: string) {
  const sessionId = (stringFlagOrExit(flags, 'session-id') ?? envHippoSessionId() ?? '').trim();
  if (!sessionId) {
    fail('session id required (set HIPPO_SESSION_ID or pass --session-id)');
  }
  return { sessionId, tenantId: goalTenant(flags, defaultTenantId) };
}

function readGoalPolicy(flags: CliFlags): { policyType: PolicyType } | undefined {
  if (flagValueless(flags, 'policy')) {
    fail('--policy requires a value (e.g., --policy error-prioritized)');
  }
  const policyRaw = stringFlag(flags, 'policy');
  if (policyRaw === undefined) return undefined;
  if (!isGoalPolicyType(policyRaw)) {
    fail(`Unknown --policy '${policyRaw}'. Expected one of: ${GOAL_POLICY_TYPES.join(' | ')}.`);
  }
  return { policyType: policyRaw };
}

function readGoalLevel(flags: CliFlags): number | undefined {
  if (flagValueless(flags, 'level')) {
    fail('--level requires a value (e.g., --level 1)');
  }
  const levelRaw = stringFlag(flags, 'level');
  if (levelRaw === undefined) return undefined;
  const parsed = Number(levelRaw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2 || !Number.isInteger(parsed)) {
    fail('--level must be an integer in [0, 2]');
  }
  return parsed;
}

async function pushGoal(
  hippoRoot: string,
  defaultTenantId: string,
  args: string[],
  flags: CliFlags,
): Promise<void> {
  const rawName = args.join(' ').trim();
  // Sanitize at WRITE time so corrupt names never enter the DB, and before the empty check so a
  // name of control characters alone is no name.
  const name = sanitizeLogMessage(rawName).trim();
  if (!name) {
    fail(
      'Usage: hippo goal push <name> [--policy <type>] [--success "<condition>"] [--level N] [--parent <goalId>]',
    );
  }
  if (name !== rawName) {
    printError('note: stripped control characters from goal name');
  }
  const { sessionId, tenantId } = resolveGoalSession(flags, defaultTenantId);

  const policy = readGoalPolicy(flags);

  if (flagValueless(flags, 'success')) {
    fail('--success requires a value (e.g., --success "<condition>")');
  }
  const successCondition = stringFlag(flags, 'success');

  const level = readGoalLevel(flags);

  if (flagValueless(flags, 'parent')) {
    fail('--parent requires a value (e.g., --parent <goalId>)');
  }
  const parentGoalId = stringFlag(flags, 'parent');

  const goal = await api.goalPush(cliApiContext(hippoRoot, tenantId), {
    sessionId,
    goalName: name,
    level,
    parentGoalId,
    successCondition,
    policy,
  });
  console.log(goal.id);
}

async function listGoals(
  hippoRoot: string,
  defaultTenantId: string,
  flags: CliFlags,
): Promise<void> {
  const { sessionId, tenantId } = resolveGoalSession(flags, defaultTenantId);
  const showAll = boolFlag(flags, 'all');
  const goals = await api.goalList(cliApiContext(hippoRoot, tenantId), { sessionId, all: showAll });

  if (goals.length === 0) {
    console.log('(no goals)');
    return;
  }

  // Four columns (id, status, goal_name, outcome); tests only check substrings, so the count is not
  // asserted.
  const rows = goals.map((g) => ({
    id: g.id,
    status: g.status,
    name: sanitizeLogMessage(g.goalName),
    outcome: g.outcomeScore !== undefined ? g.outcomeScore.toString() : '-',
  }));
  const widths = {
    id: Math.max(2, ...rows.map((r) => r.id.length)),
    status: Math.max(6, ...rows.map((r) => r.status.length)),
    name: Math.max(4, ...rows.map((r) => r.name.length)),
    outcome: Math.max(7, ...rows.map((r) => r.outcome.length)),
  };
  const pad = (s: string, w: number): string => s + ' '.repeat(Math.max(0, w - s.length));
  console.log(
    `${pad('id', widths.id)}  ${pad('status', widths.status)}  ${pad('name', widths.name)}  ` +
      pad('outcome', widths.outcome),
  );
  for (const r of rows) {
    console.log(
      `${pad(r.id, widths.id)}  ${pad(r.status, widths.status)}  ${pad(r.name, widths.name)}  ` +
        pad(r.outcome, widths.outcome),
    );
  }
}

async function completeGoal(
  hippoRoot: string,
  tenantId: string,
  args: string[],
  flags: CliFlags,
): Promise<void> {
  const id = args[0];
  if (!id) {
    fail('Usage: hippo goal complete <id> [--outcome <0..1>] [--no-propagate]');
  }
  let outcomeScore: number | undefined;
  if (flagValueless(flags, 'outcome')) {
    fail('--outcome requires a value (e.g., --outcome 0.9)');
  }
  const outcomeRaw = stringFlag(flags, 'outcome');
  if (outcomeRaw !== undefined) {
    const parsed = Number(outcomeRaw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      fail('--outcome must be a number in [0, 1]');
    }
    outcomeScore = parsed;
  }
  const noPropagate = boolFlag(flags, 'no-propagate');
  const moved = await api.goalComplete(cliApiContext(hippoRoot, tenantId), id, {
    outcomeScore,
    noPropagate,
  });
  sayMoved(moved, 'open', id, tenantId);
}

async function suspendGoal(hippoRoot: string, tenantId: string, args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    fail('Usage: hippo goal suspend <id>');
  }
  sayMoved(await api.goalSuspend(cliApiContext(hippoRoot, tenantId), id), 'active', id, tenantId);
}

async function resumeGoal(hippoRoot: string, tenantId: string, args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    fail('Usage: hippo goal resume <id>');
  }
  sayMoved(await api.goalResume(cliApiContext(hippoRoot, tenantId), id), 'suspended', id, tenantId);
}

export async function handleGoal({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const sub = args[0];
  if (!sub) {
    fail('Usage: hippo goal <push|list|complete|suspend|resume> [args]');
  }
  requireInit(hippoRoot);
  const subArgs = args.slice(1);
  switch (sub) {
    case 'push':
      await pushGoal(hippoRoot, tenantId, subArgs, flags);
      return;
    case 'list':
      await listGoals(hippoRoot, tenantId, flags);
      return;
    case 'complete':
      await completeGoal(hippoRoot, goalTenant(flags, tenantId), subArgs, flags);
      return;
    case 'suspend':
      await suspendGoal(hippoRoot, goalTenant(flags, tenantId), subArgs);
      return;
    case 'resume':
      await resumeGoal(hippoRoot, goalTenant(flags, tenantId), subArgs);
      return;
    default:
      fail(`Unknown goal subcommand: ${sub}. Expected: push | list | complete | suspend | resume.`);
  }
}
