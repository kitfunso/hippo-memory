// `hippo audit`: list and prune the audit log.

import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { MAX_AUDIT_LIMIT } from '../../base/util/limits.js';
import type { AuditResult } from '../../base/memory/memory-audit.js';
import * as api from '../../api/index.js';
import { pinnedUnhomedRules, unpinUnhomedRule } from '../../api/memories/pin.js';
import type { Context } from '../../api/types.js';
import { parseOlderThanFlag } from './audit-prune.js';
import { cliApiContext } from './api-context.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  parseListLimit,
  dateFlagMs,
  stringFlag,
} from './flag-values.js';
import { resolveAuthRoot } from './shared.js';
import { errorMessage } from '../../base/util/log.js';
import { fail } from './exit.js';
import { plural } from '../../base/util/format.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { AUDIT_OPS } from '../../base/records/audit-ops.js';
import type { AuditEvent } from '../../base/ports/store/types.js';
import type { AuditOp } from '../../base/records/audit-ops.js';
import { cliGlobalRoot } from './cli-global.js';

// Audit log subcommands (`hippo audit list`)

const VALID_AUDIT_OPS: ReadonlySet<AuditOp> = new Set<AuditOp>(AUDIT_OPS);

function formatAuditRow(ev: AuditEvent): string {
  const target = ev.targetId ?? '-';
  const { notes, records } = ev.metadata ?? {};
  if (ev.op === 'forget_person' || ev.op === 'undo') {
    const counts = `${plural(Number(notes), 'note')}, ${plural(Number(records), 'record')}`;
    return `${ev.ts}  ${ev.actor}  ${ev.op}  ${counts}`;
  }
  const meta = JSON.stringify(ev.metadata ?? {});
  return `${ev.ts}  ${ev.actor}  ${ev.op}  ${target}  ${meta}`;
}

function readAuditOp(flags: CliFlags): AuditOp | undefined {
  const opFlag = stringFlag(flags, 'op');
  // SAFETY: Set.has only compares by value, so a string outside the audit ops is a plain miss.
  if (opFlag && !VALID_AUDIT_OPS.has(opFlag as AuditOp)) {
    // Built from the Set so the message cannot drift from the valid ops.
    const expected = Array.from(VALID_AUDIT_OPS).join(' | ');
    fail(`Unknown --op value: ${opFlag}. Expected one of: ${expected}.`);
  }
  // SAFETY: the exit above rejects every non-empty opFlag outside VALID_AUDIT_OPS, and an empty one
  // is returned as given.
  return opFlag as AuditOp | undefined;
}

function readAuditLimit(flags: CliFlags): number {
  const limit = parseListLimit(flags);
  if (limit > MAX_AUDIT_LIMIT) {
    fail(`--limit must be between 1 and ${MAX_AUDIT_LIMIT} (got ${limit}).`);
  }
  return limit;
}

const storeWords = (flags: CliFlags): string =>
  boolFlag(flags, 'global') ? ' in the global store' : '';

async function listAuditEvents(root: string, tenantId: string, flags: CliFlags): Promise<void> {
  const asJson = boolFlag(flags, 'json');

  const op = readAuditOp(flags);

  const since = stringFlag(flags, 'since');
  const sinceMs = since === undefined ? undefined : dateFlagMs(since);
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
    fail(
      `Invalid --since: ${since} (expected an ISO timestamp like 2026-04-22 or 2026-04-22T12:00:00Z).`,
    );
  }

  const limit = readAuditLimit(flags);

  const ctx: api.Context = {
    ...cliApiContext(root, tenantId),
    actor: { subject: CLI_ACTOR, role: 'admin' },
  };
  const events = await api.auditList(ctx, {
    op,
    since: sinceMs === undefined ? undefined : new Date(sinceMs).toISOString(),
    limit,
  });

  if (asJson) {
    console.log(JSON.stringify(events));
    return;
  }

  if (events.length === 0) {
    console.log('No audit events.');
    return;
  }

  console.log('ts  actor  op  target_id  metadata');
  for (const ev of events) {
    console.log(formatAuditRow(ev));
  }
}

async function pruneAuditLog(root: string, tenantId: string, flags: CliFlags): Promise<void> {
  const olderThanRaw = stringFlag(flags, 'older-than') ?? '';
  if (!olderThanRaw) {
    fail('Usage: hippo audit prune --older-than <Nd> [--dry-run] [--tenant <t>] [--global]');
  }
  let olderThanDays: number;
  try {
    olderThanDays = parseOlderThanFlag(olderThanRaw);
  } catch (e) {
    fail(errorMessage(e));
  }
  const dryRun = boolFlag(flags, 'dry-run');
  const asJson = boolFlag(flags, 'json');

  const result = await api.auditPrune(cliApiContext(root, tenantId), {
    olderThanDays,
    dryRun,
  });

  if (asJson) {
    console.log(JSON.stringify(result));
    return;
  }
  const verb = dryRun ? 'would delete' : 'deleted';
  console.log(
    `audit prune: ${verb} ${plural(result.count, 'row')} for tenant "${tenantId}"${storeWords(flags)} ` +
      `with ts < ${result.cutoff}`,
  );
  if (dryRun) {
    console.log('(dry-run; re-run without --dry-run to actually delete)');
  }
}

async function printAuditLog(
  root: string,
  tenantId: string,
  args: string[],
  flags: CliFlags,
): Promise<void> {
  const sub = args[0];
  if (sub === 'list') {
    await listAuditEvents(root, tenantId, flags);
    return;
  }
  if (sub === 'prune') {
    await pruneAuditLog(root, tenantId, flags);
    return;
  }
  fail(`Unknown audit subcommand: ${sub}. Expected: list | prune.`);
}

/** `audit repair --pins`: lists the pinned rules saved with no project; `--apply` unpins them. */
async function repairUnhomedPins(ctx: Context, apply: boolean, flags: CliFlags): Promise<void> {
  const rules = await pinnedUnhomedRules(ctx.store, ctx.tenantId);
  if (apply) for (const rule of rules) await unpinUnhomedRule(ctx, rule);
  if (boolFlag(flags, 'json')) {
    const listed = rules.map(({ id, content }) => ({ id, content }));
    console.log(JSON.stringify({ applied: apply, rules: listed }));
    return;
  }
  const count = plural(rules.length, 'pinned rule');
  if (rules.length === 0) {
    const elsewhere = boolFlag(flags, 'global') ? '' : ' Add --global to check the global store.';
    console.log(`No pinned rule without a project in this store.${elsewhere}`);
    return;
  }
  console.log(
    apply ? `Unpinned ${count} with no project. Every note is kept.` : `${count} with no project:`,
  );
  for (const rule of rules) console.log(`  ${rule.id}: ${truncateWithEllipsis(rule.content, 80)}`);
  const again = `hippo remember "<rule>"${boolFlag(flags, 'global') ? ' --global' : ''} --pin`;
  console.log(
    apply
      ? `To keep one as a standing rule: ${again}`
      : 'Preview only. These rules already stay out of every project. Add --apply to take the pins off and ' +
          'keep the notes; they then stop printing as pins outside a project too.',
  );
}

async function auditRepair(hippoRoot: string, tenantId: string, flags: CliFlags): Promise<void> {
  const apply = boolFlag(flags, 'apply') && !boolFlag(flags, 'dry-run');
  const root = boolFlag(flags, 'global') ? cliGlobalRoot() : hippoRoot;
  if (boolFlag(flags, 'pins')) {
    await repairUnhomedPins(cliApiContext(root, tenantId), apply, flags);
    return;
  }
  const result = await api.memoryQualityRepair(cliApiContext(root, tenantId), apply);
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(
    `Quality repair ${apply ? 'apply' : 'preview'}: ${result.issues.length} issue(s) across ${result.total} memories.`,
  );
  for (const issue of result.issues) {
    console.log(
      `  [${issue.disposition}] ${issue.id}: ${issue.reason}${issue.protection ? ` (${issue.protection})` : ''}`,
    );
  }
  for (const blocker of result.blockers) {
    console.log(
      `  Blocked: ${blocker}. Repair never upgrades a store; any other hippo command does, then run repair again.`,
    );
  }
  const restore = `hippo dormant restore <id>${boolFlag(flags, 'global') ? ' --global' : ''}`;
  if (result.backup) {
    console.log(
      `Backup: ${result.backup}\nMoved ${result.appliedIds.length} memories to dormant storage. Recovery: ${restore}.`,
    );
  } else if (apply && result.supported) {
    console.log('Nothing moved: no unprotected memory has a certain defect.');
  }
  for (const warning of result.warnings) console.log(`Warning: ${warning}`);
  if (!apply) {
    console.log(
      'Preview only. Add --apply to move set-aside memories to dormant storage. Pin a review memory to keep it.',
    );
  }
}

async function fixAuditErrors(
  root: string,
  tenantId: string,
  result: AuditResult,
  flags: CliFlags,
): Promise<void> {
  const errors = result.issues.filter((i) => i.severity === 'error');
  if (errors.length > 0 && boolFlag(flags, 'dry-run')) {
    console.log(
      `\nWould remove ${errors.length} error-severity memories${storeWords(flags)} (dry run, nothing deleted).`,
    );
    console.log(`${result.issues.length - errors.length} warnings would remain (review manually).`);
  } else if (errors.length > 0) {
    const ctx = cliApiContext(root, tenantId);
    const removedCount = (await api.auditRemoveErrors(ctx, 'audit --fix', errors)).length;
    console.log(`\nRemoved ${removedCount} error-severity memories${storeWords(flags)}.`);
    console.log(`${result.issues.length - errors.length} warnings remain (review manually).`);
  } else {
    console.log(`\nNo error-severity issues. Warnings require manual review.`);
  }
}

export async function handleAudit({
  hippoRoot,
  tenantId: ownTenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const tenantId = stringFlag(flags, 'tenant')?.trim() || ownTenantId;
  if (args[0] === 'repair') {
    await auditRepair(hippoRoot, tenantId, flags);
    return;
  }
  // One store for every form below: a delete must run on the store that the user named.
  const root = resolveAuthRoot(hippoRoot, flags);
  // `audit list` and `audit prune` are the audit-log subcommands; other forms (no sub, --fix) keep
  // the memory-quality auditor.
  if (args[0] === 'list' || args[0] === 'prune') {
    await printAuditLog(root, tenantId, args, flags);
    return;
  }
  if (boolFlag(flags, 'json')) {
    fail('--json is for hippo audit list, prune and repair. Nothing was checked or removed.');
  }
  const result = await api.auditMemoryQuality(cliApiContext(root, tenantId));
  const shouldFix = boolFlag(flags, 'fix');

  if (result.issues.length === 0) {
    console.log(`All ${result.total} memories passed quality checks.`);
  } else {
    console.log(
      `Audited ${result.total} memories: ${result.clean} clean, ${result.issues.length} issues\n`,
    );
    for (const issue of result.issues) {
      const icon = issue.severity === 'error' ? 'ERR' : 'WARN';
      console.log(`  [${icon}] ${issue.memoryId}: ${issue.reason}`);
      console.log(`         "${truncateWithEllipsis(issue.content, 80)}"`);
    }
    if (shouldFix) {
      await fixAuditErrors(root, tenantId, result, flags);
    } else {
      console.log(`\nRun with --fix to auto-remove error-severity issues.`);
    }
  }
}
