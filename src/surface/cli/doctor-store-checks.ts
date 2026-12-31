// The `hippo doctor` checks that read the database and the compaction spool.

import * as path from 'node:path';
import type { StoreHealth } from '../../base/ports/store/diagnostics.js';
import { openFix } from '../../base/errors/store-open.js';
import {
  REPLAY_AFTER_MS,
  TRANSCRIPT_FILL_WINDOW_MS,
} from '../../base/session/compaction-timing.js';
import { SPOOL_DIR, type SpoolFs } from '../../infra/spool-files.js';
import { spoolCounts, type SpoolCounts } from '../../infra/spool-counts.js';
import { globalProjectRepairPlan } from '../../api/objects/projects.js';
import { pinnedUnhomedRules } from '../../api/memories/pin.js';
import { AGENT_MEMORY_SOURCE_PREFIX } from '../../base/memory/agent-memory-tools.js';
import { namesakeNames, projectNames, sharedId } from '../../base/scope/project-identity.js';
import { isSharedStore } from '../../host/config-file.js';
import { resolveProjectIdentity } from '../../host/project-identity.js';
import { errorFields, errorMessage, log, plainLine } from '../../base/util/log.js';
import { DAY_MS } from '../../base/util/time.js';
import { mergeCommand, plural } from '../../base/util/format.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import type { DoctorCheck, DoctorStore } from './doctor.js';
import { cliMachine } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';

// Migration 46 creates failure_log; a read-only open no longer creates it on an older store.
const FAILURE_LOG_SCHEMA = 46;

/** The failed-tool-call count over the last 7 days, or why it could not be read. */
function failuresCheck(failures: StoreHealth['failures'], schemaVersion: number): DoctorCheck {
  if (failures.ok) {
    return {
      id: 'failures',
      status: 'info',
      detail: `${failures.value} failed tool calls logged in 7 days (hippo failures for detail)`,
    };
  }
  if (!failures.message.includes('no such table')) {
    return {
      id: 'failures',
      status: 'warn',
      detail: `cannot read the failure log: ${failures.message}`,
    };
  }
  return schemaVersion < FAILURE_LOG_SCHEMA
    ? {
        id: 'failures',
        status: 'info',
        detail: 'no failure log yet (hippo creates it on the next write)',
      }
    : {
        id: 'failures',
        status: 'warn',
        detail: 'the failure_log table is missing, so failed tool calls are not being logged',
      };
}

/** How many superseded_by links cross a tenant; schema v67 refuses new ones, so a count is old data. */
function supersedeLinksCheck(links: StoreHealth['crossTenantSupersedes']): DoctorCheck {
  if (!links.ok) {
    return {
      id: 'supersede-links',
      status: 'warn',
      detail: `cannot read the supersede links: ${links.message}`,
    };
  }
  if (links.value === 0) {
    return {
      id: 'supersede-links',
      status: 'pass',
      detail: 'every superseded_by link stays inside its tenant',
    };
  }
  return {
    id: 'supersede-links',
    status: 'warn',
    detail: `superseded_by links that name a row of another tenant: ${links.value}, written before schema v67`,
  };
}

/** The Slack channels an update closed; no line for a store that has none. */
function slackScopeCheck(closures: StoreHealth['slackClosures']): DoctorCheck[] {
  if (closures === undefined || (closures.ok && closures.value.length === 0)) return [];
  const check = { id: 'slack-scope', status: 'warn' } as const;
  if (!closures.ok) {
    return [{ ...check, detail: `cannot read the closed Slack channels: ${closures.message}` }];
  }
  const named = closures.value
    .map((c) => {
      const tenant = c.tenantId === DEFAULT_TENANT_ID ? '' : ` of tenant ${plainLine(c.tenantId)}`;
      return `${plainLine(c.channel)}${tenant} (${c.rows})`;
    })
    .join(', ');
  return [
    {
      ...check,
      detail:
        `hippo closed ${plural(closures.value.length, 'Slack channel')}, because the store has no proof that ` +
        `they are public. Imports by version 3.38.0 and older kept none: ${named}`,
      fix:
        'hippo slack backfill --channel <id> reads the type of a channel from Slack.\n' +
        'A public channel opens again. A private one stays closed.\n' +
        'In the home folder add --since <today>, so that the channel history stays out of the home store.\n' +
        'To read one now: hippo recall "..." --scope slack:private:<id>\n' +
        'Its old joined notes: --scope unknown:legacy',
    },
  ];
}

/** How long ago the store last slept (consolidated), or why that history could not be read. */
function sleepCheck(lastSleep: StoreHealth['lastSleep'], now: Date): DoctorCheck {
  if (!lastSleep.ok) {
    return {
      id: 'sleep',
      status: 'info',
      detail: `sleep history unavailable (${lastSleep.message})`,
    };
  }
  const last = lastSleep.value;
  const when = last !== undefined ? Date.parse(last) : Number.NaN;
  if (Number.isNaN(when)) {
    return {
      id: 'sleep',
      status: 'warn',
      detail: 'hippo has never slept (consolidated) in this store',
      fix: 'hippo sleep   (the session-end hook runs it automatically)',
    };
  }
  const days = Math.floor((now.getTime() - when) / DAY_MS);
  return days > 7
    ? {
        id: 'sleep',
        status: 'warn',
        detail: `last sleep ${days} days ago`,
        fix: 'hippo sleep, and check the session-end hook is installed',
      }
    : {
        id: 'sleep',
        status: 'pass',
        detail: `last sleep ${days === 0 ? 'today' : `${plural(days, 'day')} ago`}`,
      };
}

interface SpoolRead {
  counts: SpoolCounts;
  /** The detail's `; spool not read: <msg>` tail, empty when the spool was read. */
  unread: string;
}

/** Spool counts in their own try, so a spool that cannot be read never hides the database
 * counts. */
function readSpool(store: string, now: Date, spoolFs?: SpoolFs): SpoolRead {
  try {
    return { counts: spoolCounts(store, now, REPLAY_AFTER_MS, spoolFs), unread: '' };
  } catch (err) {
    return {
      counts: { waiting: 0, stale: 0, bad: 0 },
      unread: `; spool not read: ${errorMessage(err)}`,
    };
  }
}

/**
 * Compaction records the PostCompact hook left unfinished and spool files a replay has not
 * finished, which `hippo sleep` replays.
 */
function compactionsCheck(
  compactions: StoreHealth['compactions'],
  store: string,
  now: Date,
  spoolFs?: SpoolFs,
): DoctorCheck {
  if (!compactions.ok) return unreadCompactionsCheck(compactions.message);
  const { total, summarised, started } = compactions.value;
  const stuck = summarised + started;
  const { counts: spool, unread } = readSpool(store, now, spoolFs);
  const spooled = spool.waiting + spool.stale + spool.bad > 0;
  const recorded = `${plural(total, 'compaction')} recorded, none stuck`;
  if (stuck === 0 && !spooled && unread === '') {
    return { id: 'compactions', status: 'pass', detail: recorded };
  }
  const fix = compactionsFix(stuck, spool, store);
  const unfinished =
    stuck === 0
      ? `${recorded} in the store`
      : `${plural(stuck, 'compaction')} unfinished after 10 minutes ` +
        `(${summarised} with a summary whose memories are not saved yet, ${started} with no summary yet)`;
  const note = spooled
    ? `; spool: ${spool.waiting} waiting, ${spool.stale} left by a replay that stopped, ${spool.bad} .bad`
    : '';
  return {
    id: 'compactions',
    status: 'warn',
    detail: `${unfinished}${note}${unread}`,
    fix: fix.join('; '),
  };
}

function unreadCompactionsCheck(message: string): DoctorCheck {
  return message.includes('no such table')
    ? {
        id: 'compactions',
        status: 'info',
        detail: 'no compaction records yet (hippo creates them on the next write)',
      }
    : {
        id: 'compactions',
        status: 'warn',
        detail: `cannot read the compaction records: ${message}`,
      };
}

function compactionsFix(stuck: number, spool: SpoolCounts, store: string): string[] {
  return [
    stuck + spool.waiting + spool.stale > 0 ? 'hippo sleep   (replays them)' : '',
    spool.bad > 0
      ? `open the .bad files in ${path.join(store, SPOOL_DIR)}, save what you still need with hippo remember, then ` +
        `delete them`
      : '',
  ].filter((s) => s !== '');
}

/** Old project tags in the global store, counted by the repair's own plan so a truly user-global
 * merge never warns. */
export async function projectsCheck(global: DoctorStore, tenantId: string): Promise<DoctorCheck> {
  try {
    const r = await globalProjectRepairPlan(global, tenantId, cliMachine());
    const found = [
      r.copies.length > 0 ? `${r.copies.length} imported notes copied under the wrong project` : '',
      r.folds.length > 0
        ? `old project names that now resolve to another project: ` +
          `${r.folds.map((f) => `${f.from} -> ${f.into}`).join(', ')}`
        : '',
      r.collisions.length > 0
        ? `old project names shared by several projects, folded by hand only: ` +
          `${r.collisions.map((c) => `${c.name} (${c.ids.join(', ')})`).join('; ')}`
        : '',
      r.toProject.length + r.setAside.length > 0
        ? `${r.toProject.length + r.setAside.length} merged memories tagged user-global`
        : '',
    ].filter((s) => s !== '');
    return found.length === 0
      ? {
          id: 'projects',
          status: 'pass',
          detail: 'no duplicate or out-of-date project tags in the global store',
        }
      : {
          id: 'projects',
          status: 'warn',
          detail: `global store: ${found.join('; ')}`,
          fix: 'hippo projects repair --global   (dry run; add --apply to write)',
        };
  } catch (err) {
    return {
      id: 'projects',
      status: 'info',
      detail: `project tags not checked (${errorMessage(err)})`,
    };
  }
}

/** Pinned rules in the global store that were saved with no project, which reads keep out of one. */
export async function unhomedPinChecks(
  global: DoctorStore,
  tenantId: string,
): Promise<DoctorCheck[]> {
  try {
    const { length } = await pinnedUnhomedRules(global, tenantId);
    if (length === 0) return [];
    return [
      {
        id: 'unhomed-pins',
        status: 'warn',
        detail:
          `global store: ${plural(length, 'pinned rule')} saved with no project. Hippo cannot know ` +
          'the project, so such a rule prints only outside a project',
        fix: 'hippo audit repair --global --pins   (preview; add --apply to take the pins off)',
      },
    ];
  } catch (err) {
    return [
      {
        id: 'unhomed-pins',
        status: 'info',
        detail: `pinned rules with no project not checked (${errorMessage(err)})`,
      },
    ];
  }
}

/** Notes in the global store that carry only this folder's plain name. */
export async function folderNameChecks(
  global: DoctorStore,
  folder: string,
  tenantId: string,
): Promise<DoctorCheck[]> {
  try {
    const project = resolveProjectIdentity(folder);
    const names = namesakeNames(project);
    if (names.length === 0 || isSharedStore(cliGlobalRoot())) return [];
    const tallies = await global.projectTags.originTallies(tenantId, 'shared:');
    return tallies.flatMap(({ origin, live: notes }) => {
      if (!origin || !names.includes(origin) || notes === 0) return [];
      const merge = mergeCommand(origin, sharedId(project), ' --global --apply');
      return [
        {
          id: 'folder-name',
          status: 'warn' as const,
          detail:
            `${plural(notes, 'old note')} in the global store under the plain folder name ${origin}, which another ` +
            `folder may have too, so agents here do not read them`,
          fix:
            `hippo context   (takes back the notes whose session or copy shows they are of this folder), ` +
            `then for the rest   ${merge}   ` +
            `(moves every note of that name here; not when they are of two folders)`,
        },
      ];
    });
  } catch (err) {
    log.debug('doctor: notes under the plain folder name not read', errorFields(err));
    return [];
  }
}

// A rename leaves one or two old names; with more, some may be other projects, so no merge is given.
const RENAMED_FROM_MAX = 2;

function manyNamesCheck(
  others: readonly { origin: string; live: number }[],
  total: number,
): DoctorCheck {
  const sorted = [...others].sort((a, b) => b.live - a.live || a.origin.localeCompare(b.origin));
  // A name comes from a folder, so it is another person's text and must not steer the terminal.
  const listed = sorted.map(
    (o) => `${o.origin.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?')} ${o.live}`,
  );
  const sum = others.reduce((n, o) => n + o.live, 0);
  return {
    id: 'project-name',
    status: 'warn',
    detail:
      `${sum} of ${total} memories here carry ${others.length} other project names: ` +
      `${listed.join(', ')}; agents in this folder do not get them`,
    fix: 'if one of them is an old name of this folder, see docs/moving-a-project.md',
  };
}

/** Rows under another project name are kept from this folder's agents, which is where a rename or a new
 * remote leaves them. A shared store holds its members' names, so it is not checked. */
export async function renamedProjectChecks(
  store: DoctorStore,
  root: string,
  tenantId: string,
): Promise<DoctorCheck[]> {
  try {
    const project = resolveProjectIdentity(path.dirname(root));
    if (project.name === '' || isSharedStore(root)) return [];
    const tallies = await store.projectTags.originTallies(tenantId, AGENT_MEMORY_SOURCE_PREFIX);
    const mine = projectNames(project);
    const others = tallies.flatMap(({ origin, live }) =>
      origin && live > 0 && !mine.includes(origin) ? [{ origin, live }] : [],
    );
    if (others.length === 0) return [];
    const total = tallies.reduce((sum, t) => sum + t.live, 0);
    if (others.length > RENAMED_FROM_MAX) return [manyNamesCheck(others, total)];
    const held = others.map(
      (o) => `${o.live} of ${total} memories here carry the project name ${o.origin}`,
    );
    const merges = others.map((o) => mergeCommand(o.origin, project.name, ' --apply'));
    return [
      {
        id: 'project-name',
        status: 'warn',
        detail: `${held.join('; ')}; this folder is now ${project.name}, so agents here do not get them`,
        fix: `${merges.join('; ')}   (only for a name this project had before)`,
      },
    ];
  } catch (err) {
    // A database that cannot be read is the schema check's finding; a second line adds nothing.
    log.debug('doctor: project names not read', errorFields(err));
    return [];
  }
}

function schemaCheck(have: number, want: number): DoctorCheck {
  return have === want
    ? { id: 'schema', status: 'pass', detail: `database schema v${have}` }
    : have > want
      ? {
          id: 'schema',
          status: 'fail',
          detail: `database schema v${have} is newer than this hippo (v${want})`,
          fix: 'npm install -g hippo-memory@latest',
        }
      : {
          id: 'schema',
          status: 'info',
          detail: `database schema v${have}; hippo migrates it to v${want} on the next write`,
        };
}

function memoriesCheck(memories: number | null, dormant: number | null): DoctorCheck {
  const memoryCheck: DoctorCheck = {
    id: 'memories',
    status: 'info',
    detail: `${memories ?? '?'} memories${dormant !== null ? `, ${dormant} dormant` : ''}`,
  };
  if (memories === 0) {
    memoryCheck.status = 'warn';
    memoryCheck.fix = 'hippo learn --git   (seed lessons from git history)';
  }
  return memoryCheck;
}

/**
 * Whether the full-text index still matches `memories`; opening a current store no longer checks,
 * so doctor reports and sleep repairs.
 */
function ftsCheck(fts: StoreHealth['fts']): DoctorCheck {
  if (!fts.ok) {
    return { id: 'fts', status: 'warn', detail: `cannot read the full-text index: ${fts.message}` };
  }
  const counts = fts.value;
  if (counts === null) {
    return {
      id: 'fts',
      status: 'info',
      detail: 'no full-text index; search uses slower LIKE matching',
    };
  }
  if (counts.memories === counts.fts) {
    return { id: 'fts', status: 'pass', detail: `full-text index in sync (${counts.fts} rows)` };
  }
  return {
    id: 'fts',
    status: 'warn',
    detail:
      `full-text index out of sync: ${counts.fts} indexed rows for ${counts.memories} memories, so search can ` +
      `miss memories or match removed ones`,
    fix: 'hippo sleep   (re-syncs the index)',
  };
}

function tokensCheck(tokens: StoreHealth['tokens']): DoctorCheck {
  if (!tokens.ok) {
    log.debug(`doctor: token ledger not read: ${tokens.message}`);
    return {
      id: 'tokens',
      status: 'info',
      detail: 'no token ledger yet (created on the next write)',
    };
  }
  const tally = tokens.value;
  return {
    id: 'tokens',
    status: 'info',
    detail:
      `${tally.injected} memory blocks sent to agents in 7 days, about ${tally.tokensSent} tokens sent ` +
      `and ${tally.tokensReread} re-read by later model calls (hippo tokens for detail)`,
  };
}

/** Checks that read the store's database; a store that cannot be opened becomes one failed
 * schema check. */
export async function databaseChecks(
  { diagnostics }: DoctorStore,
  store: string,
  now: Date,
  spoolFs?: SpoolFs,
): Promise<DoctorCheck[]> {
  let health: StoreHealth;
  try {
    health = await diagnostics.health({
      since: new Date(now.getTime() - 7 * DAY_MS).toISOString(),
      stuckBefore: new Date(now.getTime() - REPLAY_AFTER_MS).toISOString(),
      transcriptFloor: new Date(now.getTime() - TRANSCRIPT_FILL_WINDOW_MS).toISOString(),
    });
  } catch (err) {
    return [
      {
        id: 'schema',
        status: 'fail',
        detail: `cannot open the database: ${errorMessage(err)}`,
        fix: openFix(err),
      },
    ];
  }
  return [
    schemaCheck(health.schemaVersion, health.binarySchemaVersion),
    memoriesCheck(health.memories, health.dormant),
    ftsCheck(health.fts),
    tokensCheck(health.tokens),
    failuresCheck(health.failures, health.schemaVersion),
    sleepCheck(health.lastSleep, now),
    compactionsCheck(health.compactions, store, now, spoolFs),
    supersedeLinksCheck(health.crossTenantSupersedes),
    ...slackScopeCheck(health.slackClosures),
  ];
}
