// The `hippo projects` verb: list a store's project names, fold an old worktree name into its repo,
// repair old tags in one pass.

import * as path from 'node:path';
import * as api from '../../api/index.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { type CliFlags, type CommandContext, boolFlag } from './flag-values.js';
import { resolveAuthRoot } from './shared.js';
import { printError } from './output.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { mergeCommand } from '../../base/util/format.js';
import { localDay } from '../../base/util/token-text.js';
import { GIT_CALL_TIMEOUT_MS } from '../../base/util/time.js';
import { processGit } from '../../infra/git-runner.js';
import { sharedId } from '../../base/scope/project-identity.js';
import { resolveProjectIdentity } from '../../host/project-identity.js';

/** Each linked worktree's old project name, to the name the listed store has for its repo. */
function worktreeNames(isGlobal: boolean): Map<string, string> {
  const run = processGit.run(['worktree', 'list', '--porcelain'], {
    timeoutMs: GIT_CALL_TIMEOUT_MS,
    stderr: 'drop',
  });
  if (!run.ok) {
    const expected = errorCode(run.error) === 'ENOENT' || run.status === 128;
    if (!expected) {
      log.once(
        'projects:git-worktree-list',
        'warn',
        'git worktree list failed',
        errorFields(run.error),
      );
    }
    return new Map();
  }
  const paths = run.stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
  if (paths.length < 2) return new Map();
  const repo = resolveProjectIdentity(paths[0]);
  const main = isGlobal ? sharedId(repo) : repo.name;
  return new Map(paths.slice(1).map((dir) => [path.basename(dir).toLowerCase(), main]));
}

function label(origin: string | null): string {
  return origin === null ? '(unknown)' : origin === '' ? '(user-global)' : origin;
}

function hint(
  p: api.ProjectSummary,
  worktrees: Map<string, string>,
  globalFlag: '' | ' --global',
): string {
  const main = p.origin ? worktrees.get(p.origin) : undefined;
  if (p.origin && main && main !== p.origin) {
    return `\n    a worktree of ${main}: ${mergeCommand(p.origin, main, globalFlag)}`;
  }
  return p.copiesElsewhere > 0
    ? `\n    ${p.copiesElsewhere} of its imported notes are copies also held under another name`
    : '';
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

async function projectsList(ctx: CliContext, flags: CliFlags): Promise<void> {
  const root = ctx.hippoRoot;
  const projects = await api.projectNameList(ctx);
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ store: root, projects }, null, 2));
    return;
  }
  const isGlobal = boolFlag(flags, 'global');
  const worktrees = worktreeNames(isGlobal);
  const globalFlag = isGlobal ? ' --global' : '';
  console.log(`${count(projects.length, 'project name')} in ${root} (newest write first):\n`);
  for (const p of projects) {
    console.log(
      `${label(p.origin)}  ${count(p.live, 'memory', 'memories')}, ${p.imported} imported from agent notes, ` +
        `newest ${localDay(p.newest)}${hint(p, worktrees, globalFlag)}`,
    );
  }
}

async function projectsMerge(ctx: CliContext, args: string[], flags: CliFlags): Promise<void> {
  const apply = boolFlag(flags, 'apply');
  const [from, into] = [args[1] ?? '', args[2] ?? ''];
  const r = await api.projectNameMerge(ctx, { from, into, dryRun: !apply });
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`${apply ? 'Merged' : 'Dry run: would merge'} ${from} into ${into}:`);
  console.log(
    `  ${count(
      r.setAside.length,
      'imported note copy',
      'imported note copies',
    )} set aside (${into} already holds the same note; the rest move under ${into} on the next sync)`,
  );
  console.log(
    `  ${count(r.restamped.length, 'memory', 'memories')} re-tagged, plus ${r.dormantRestamped.length} dormant and ` +
      `${count(r.compactions, 'compaction record')}`,
  );
  console.log(
    apply
      ? `Backup: ${r.backup}\nEvery id is in the audit log: hippo audit list --op project_merge`
      : 'Nothing written. Add --apply to run it.',
  );
}

async function projectsRepair(ctx: CliContext, flags: CliFlags): Promise<void> {
  const root = ctx.hippoRoot;
  const apply = boolFlag(flags, 'apply');
  const r = await api.projectNameRepair(ctx, { dryRun: !apply });
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`${apply ? 'Repaired' : 'Dry run: would repair'} ${root}:`);
  console.log(
    `  ${count(
      r.copies.length,
      'imported note copy',
      'imported note copies',
    )} under the wrong project set aside (the note stays under its own, or user-global)`,
  );
  for (const f of r.folds) {
    console.log(`  ${f.from} folded into ${f.into} (its sessions' folders resolve there now)`);
  }
  for (const c of r.collisions) {
    console.log(
      `  ${c.name} left as it is: its folders now resolve to ${c.ids.join(', ')}; fold it by hand with hippo ` +
        `projects merge`,
    );
  }
  console.log(
    `  sleep's user-global merged rows: ${r.toProject.length} re-tagged to their parents' project`,
  );
  console.log(
    `  ${r.setAside.length} set aside (parents in two projects; sleep re-merges them per project)`,
  );
  console.log(
    `  ${r.untraced.length} left as they are (no parent left to show which project; check them with hippo inspect ` +
      `<id>)`,
  );
  console.log(
    apply
      ? `Backup: ${r.backup}\nEvery id is in the audit log: hippo audit list --op project_repair`
      : 'Nothing written. Add --apply to run it.',
  );
}

export async function handleProjects({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const ctx = cliApiContext(resolveAuthRoot(hippoRoot, flags), tenantId);
  const sub = args[0] ?? 'list';
  try {
    if (sub === 'remove') {
      const { projectsRemove } = await import('./project-removal.js');
      return await projectsRemove(ctx, args, flags);
    }
    if (sub === 'list') return await projectsList(ctx, flags);
    if (sub === 'merge') return await projectsMerge(ctx, args, flags);
    if (sub === 'repair') return await projectsRepair(ctx, flags);
    printError(
      'Usage: hippo projects [list] [--json] | merge <from> <into> [--apply] | repair [--apply]' +
        ' | remove <name> [--undo] [--apply]  [--global]',
    );
    process.exitCode = 1;
  } catch (err) {
    printError(errorMessage(err));
    process.exitCode = 1;
  }
}
