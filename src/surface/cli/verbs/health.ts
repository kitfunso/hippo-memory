// Store health, connectors, the summary tree and curation verbs, in `hippo help` order.

import { DEFAULT_DORMANT_LIST_LIMIT } from '../../../base/ports/store/dormant.js';
import {
  DEFAULT_ASSEMBLE_BUDGET,
  DEFAULT_DRILL_DOWN_LIMIT,
  DEFAULT_FRESH_TAIL_COUNT,
  DEFAULT_LIST_LIMIT,
  DEFAULT_REPORT_WINDOW_DAYS,
  MAX_AUDIT_LIMIT,
  TAIL_MAX_LINES,
} from '../../../base/util/limits.js';
import { type VerbSpec, verb } from '../verb-row.js';

export const HEALTH_VERBS = {
  status: verb(() => import('../status.js'), 'handleStatus', {
    needs: ['reports', 'vectors'],
    repairsCodexWrapper: true,
    flags: {},
    usage: [
      `
  status                   Show memory health stats`,
    ],
  }),
  audit: verb(() => import('../audit.js'), 'handleAudit', {
    words: { '': 0, list: 1, prune: 1, repair: 1 },
    strictFor: {
      '--fix': ['fix', 'global', 'json', 'tenant'],
      prune: ['global', 'json', 'older-than', 'tenant'],
      repair: ['apply', 'global', 'json', 'tenant'],
    },
    destructive: true,
    scoped: true,
    flags: {
      switches: ['apply', 'dry-run', 'fix', 'global', 'json'],
      values: ['older-than', 'op', 'since', 'tenant'],
      numbers: ['limit'],
    },
    usage: [
      `
  audit [--fix]            Check memory quality (--fix removes junk; add --dry-run to preview)
    audit repair [--apply] Preview repair of memories hippo wrote itself; --apply moves certain
                           defects to dormant storage. Sleep and the daily runner apply it once
                           per store after an upgrade
      --json              Report ids, reasons, protections and schema blockers as JSON
      --global             Operate on the global store without changing its schema
                           Writes a database backup first; undo with hippo dormant restore <id>,
                           which marks the memory verified so repair leaves it alone. Sleep's
                           dormant retention still applies; the backup stays until you remove it.`,
    ],
    listedLast: [
      `
  audit <sub>              Query the audit log
    audit list             List audit events for the active tenant
      --op <op>            Filter by op (remember | recall | promote |
                           supersede | forget | archive_raw | auth_revoke,
                           and more: a wrong op prints the full list)
      --since <iso>        Lower bound on ts (ISO timestamp)
      --limit <n>          Max events (default: ${DEFAULT_LIST_LIMIT}, max: ${MAX_AUDIT_LIMIT})
      --json               Output as JSON
      --global             Operate on the global store
    audit prune            Delete audit rows older than --older-than <Nd>, such as 90d
      --dry-run            Count the rows, delete nothing
      --tenant <t>         Tenant to prune (defaults to HIPPO_TENANT)`,
    ],
  }),
  github: verb(() => import('../github.js'), 'handleGitHub', {
    words: { backfill: 1, dlq: 3 },
    needs: ['connectorWrites', 'connectorEvents'],
    flags: { switches: ['force', 'lessons', 'review'], values: ['max', 'repo', 'since'] },
    usage: [
      `
  github                   GitHub connector subcommands (backfill, dlq)
    backfill --repo <owner/name> [--since ISO] [--max <N>] [--lessons] [--review]
                           Backfill issues + comments; --lessons adds revert and CODEOWNERS lessons,
                           and --review holds each new one for an admin
    dlq list               List DLQ entries for the active tenant
    dlq replay <id> [--force]
                           Re-ingest a DLQ entry (--force skips sig check)`,
    ],
  }),
  slack: verb(() => import('../slack.js'), 'handleSlack', {
    words: { backfill: 1, dlq: 3, workspaces: 2 },
    needs: ['connectorWrites', 'connectorEvents'],
    flags: { switches: ['force'], values: ['channel', 'since', 'team', 'tenant'] },
    usage: [
      `
  slack                    Slack connector subcommands (backfill, dlq, workspaces)
    backfill --channel <id> [--since ISO]
                           Backfill a channel's history (needs SLACK_BOT_TOKEN)
    dlq list               List DLQ entries for the active tenant
    dlq replay <id> [--force]
                           Re-ingest a DLQ entry (--force skips sig check)
    workspaces <add|list|remove>
                           Map Slack workspaces (team ids) to tenants`,
    ],
  }),
  provenance: verb(() => import('../status.js'), 'handleProvenance', {
    needs: ['reports'],
    flags: { switches: ['json', 'strict'] },
    usage: [
      `
  provenance               Provenance coverage gate for kind='raw' rows
    --json                 Output as JSON
    --strict               Exit non-zero when coverage < 100%`,
    ],
  }),
  dag: verb(() => import('../dag.js'), 'handleDag', {
    flags: { switches: ['stats'] },
    usage: [
      `
  dag                      Show the summary tree: entity profiles, topic summaries, facts
    --stats                Count memories per DAG level instead`,
    ],
  }),
  drill: verb(() => import('../dag.js'), 'handleDrill', {
    needs: ['dagReads'],
    scoped: true,
    flags: {
      switches: ['cross-project', 'json'],
      values: ['budget', 'depth'],
      numbers: ['limit'],
    },
    usage: [
      `
  drill <summary-id>       Walk down a level-2 or higher DAG summary to its children
    --depth N              Levels to walk, 1 to 10 (default 1)
    --limit N              Cap children list (default ${DEFAULT_DRILL_DOWN_LIMIT})
    --budget N             Token budget for the printed children (≈ chars/4)
    --cross-project        Also search memories of your other projects
    --json                 Output as JSON`,
    ],
  }),
  assemble: verb(() => import('../dag.js'), 'handleAssemble', {
    needs: ['dagReads'],
    scoped: true,
    flags: {
      switches: ['cross-project', 'json', 'no-summarize-older'],
      values: ['budget', 'fresh-tail', 'scope', 'session'],
    },
    usage: [
      `
  assemble --session <id>  Build a session's chronological context window
    --budget N             Token budget for the printed window (default ${DEFAULT_ASSEMBLE_BUDGET})
    --fresh-tail N         Recent rows always kept verbatim (default ${DEFAULT_FRESH_TAIL_COUNT})
    --no-summarize-older   Disable older-row summary substitution
    --scope <s>            Restrict to exact scope (default: deny *:private:*)
    --cross-project        Also search memories of your other projects
    --json                 Output as JSON`,
    ],
  }),
  'correction-latency': verb(() => import('../status.js'), 'handleCorrectionLatency', {
    needs: ['reports'],
    flags: { switches: ['json'] },
    usage: [
      `
  correction-latency       Wall-clock lag from receipt to supersession (p50/p95/max)
    --json                 Output as JSON`,
    ],
  }),
  outcome: verb(() => import('../curate.js'), 'handleOutcome', {
    readOnly: 'refuse',
    repairsCodexWrapper: true,
    scoped: true,
    flags: { switches: ['bad', 'global', 'good'], lists: ['id'] },
    usage: [
      `
  outcome                  Apply feedback to last recall
    --good                 Memories were helpful
    --bad                  Memories were irrelevant
    --id <id>              Target a specific memory (repeatable)
    --global               Apply to the global store ($HIPPO_HOME or ~/.hippo/)`,
    ],
  }),
  conflicts: verb(() => import('../conflicts.js'), 'handleConflicts', {
    needs: ['conflicts'],
    flags: { switches: ['json'], values: ['status'] },
    usage: [
      `
  conflicts                List detected open memory conflicts
    --status <status>      Filter by status (default: open)
    --json                 Output as JSON`,
    ],
  }),
  resolve: verb(() => import('../conflicts.js'), 'handleResolve', {
    words: { '': 1 },
    readOnly: 'refuse',
    needs: ['conflicts'],
    destructive: true,
    flags: { switches: ['forget', 'reject-loser'], values: ['keep', 'reason'] },
    usage: [
      `
  resolve <conflict_id>    Resolve a memory conflict
    --keep <memory_id>     Memory to keep; without it, both are shown and nothing changes
    --forget               Delete the losing memory (default: halve half-life)
    --reject-loser         Tombstone the loser's value too (implies removal)
    --reason "<why>"       Reason for --reject-loser (default: conflict context)`,
    ],
  }),
  reject: verb(() => import('../rejections.js'), 'handleReject', {
    words: { '': 1 },
    needs: ['rejections'],
    destructive: true,
    flags: { switches: ['global'], values: ['reason', 'value'] },
    usage: [
      `
  reject <memory-id>       Tombstone a value so it refuses re-ingestion
    reject --value "<t>"   Pre-emptive form: tombstone a value not (currently) stored
    --reason "<why>"       Required. The tombstone stores no content — this
                           is its only human-readable identity.
                           Every row that holds the value goes, with its pin and tags;
                           unreject does not bring them back.
    --global               Reject in the global store`,
    ],
  }),
  rejections: verb(() => import('../rejections.js'), 'handleRejections', {
    needs: ['rejections'],
    flags: { switches: ['global', 'json'] },
    usage: [
      `
  rejections               List rejected-value tombstones for the active tenant
    --json                 Output as JSON
    --global               Operate on the global store`,
    ],
  }),
  unreject: verb(() => import('../rejections.js'), 'handleUnreject', {
    needs: ['rejections'],
    flags: { switches: ['global'] },
    usage: [
      `
  unreject <digest-prefix> Delete a tombstone, so the text can be saved again
                           It does not bring back a removed memory, its pin or its tags
    --global               Operate on the global store`,
    ],
  }),
  dormant: verb(() => import('../curate-held.js'), 'handleDormant', {
    needs: ['dormant'],
    scoped: true,
    flags: { switches: ['global', 'json'], numbers: ['limit'] },
    usage: [
      `
  dormant [<query>]        List faded memories sleep kept instead of deleting
                           (on by default; "dormant": {"enabled": false} deletes instead)
    --limit <n>            Max rows, newest first (default: ${DEFAULT_DORMANT_LIST_LIMIT})
    --json                 Output as JSON
    --global               Operate on the global store
    dormant restore <id>   Bring a dormant memory back to active memory
    dormant forget <id>    Delete a dormant memory permanently`,
    ],
  }),
  projects: verb(() => import('../projects.js'), 'handleProjects', {
    words: { '': 1, merge: 3, remove: 2 },
    destructive: true,
    flags: { switches: ['apply', 'global', 'json', 'undo'] },
    usage: [
      `
  projects [list]          List the project names in a store, with a hint for old worktree names
    --json                 Output as JSON
    --global               Operate on the global store
    projects merge <from> <into> [--apply]
                           Fold one project name into another (dry run unless --apply;
                           writes a backup and one audit event first)
    projects repair [--apply]
                           Set aside misfiled note imports, fold old project names into
                           their ids, re-tag merged rows (dry run unless --apply;
                           writes a backup and one audit event first)
    projects remove <name> [--apply]
                           Take out every note of one project, with what hippo made from
                           them and their shared copies (dry run unless --apply)
    projects remove <name> --undo [--apply]
                           Take back each removal of that name from the last 7 days
                           (dry run unless --apply)`,
    ],
  }),
  quarantine: verb(() => import('../curate-held.js'), 'handleQuarantine', {
    needs: ['quarantine'],
    scoped: true,
    flags: { switches: ['all', 'global', 'json'], values: ['server'] },
    usage: [
      `
  quarantine [list]       List memories pending review (text from a connector or a member)
    --all                  Include approved and rejected rows too (default: pending only)
    --json                 Output as JSON
    --global               Operate on the global store
    --server <url>         Work the queue of a team server (HIPPO_API_KEY holds a key that may review)
    quarantine approve <id> [<id> ...]
                           Release held memories to their original scope, or a held
                           promotion to the group it asks for
    quarantine reject <id> [<id> ...]
                           Keep quarantined memories hidden for good, and refuse their text from now on
                           (hippo unreject allows it again)
    quarantine edit <id> "<text>"
                           Approve it with your cleaned text, checked again
    quarantine merge <id> <into> "<text>"
                           Replace it and the live memory <into> with one text, checked again
    quarantine unscreened  List the Slack and GitHub texts with no sign of the screen, such as
                           those from before it existed; changes nothing`,
    ],
  }),
  'capture-error': verb(() => import('../hooks/capture-error.js'), 'handleCaptureError', {
    readOnly: 'skip',
    needs: ['failureLog', 'lessonWrites'],
    flags: { values: ['format', 'runtime'] },
    usage: [
      `
  capture-error            Store a failed tool call as an error memory (reads the Claude Code
                           PostToolUseFailure hook payload on stdin; skips routine failures)
    --runtime copilot      The payload came from a Copilot hook: use the store of its cwd`,
    ],
  }),
  doctor: verb(() => import('../status.js'), 'handleDoctor', {
    flags: { switches: ['json'] },
    usage: [
      `
  doctor                   Check the install: Node, store, schema, sleep, agent hooks
    --json                 Machine-readable report (exit code 1 on any failure)`,
    ],
  }),
  'support-bundle': verb(() => import('../status.js'), 'handleSupportBundle', {
    flags: { switches: ['include-logs'], values: ['out'] },
    usage: [
      `
  support-bundle           Write a redacted JSON file for a support ticket: versions, doctor,
                           config without secrets, store counts, log names; never memory text
    --out <file>           Where to write it (default: hippo-support-<time>.json here)
    --include-logs         Add the last ${TAIL_MAX_LINES} lines of each hippo log, known secret shapes
                           removed; these lines can quote memory text`,
    ],
  }),
  tokens: verb(() => import('../status.js'), 'handleTokens', {
    needs: ['reports'],
    scoped: true,
    flags: { switches: ['global', 'json'], numbers: ['days'] },
    usage: [
      `
  tokens                   Tokens of memory text hippo handed agents, per surface
                           (hook, compact-resume, context, recall, MCP, HTTP), what
                           skipping unchanged hook blocks saved, and how much of the
                           hook and compact-resume blocks later model calls re-read,
                           counted when a session ends. Estimates (characters / 4)
    --days <n>             Window in days (default: ${DEFAULT_REPORT_WINDOW_DAYS})
    --json                 Output as JSON
    --global               Operate on the global store`,
    ],
  }),
  failures: verb(() => import('../status.js'), 'handleFailures', {
    needs: ['reports'],
    scoped: true,
    flags: { switches: ['global', 'json'], numbers: ['days'] },
    usage: [
      `
  failures                 Failed tool calls capture-error saw, by outcome, and how
                           many errors first happened in another session
    --days <n>             Window in days (default: ${DEFAULT_REPORT_WINDOW_DAYS})
    --json                 Output as JSON
    --global               Operate on the global store`,
    ],
  }),
} satisfies Record<string, VerbSpec>;
