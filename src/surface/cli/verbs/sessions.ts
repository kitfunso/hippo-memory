// Continuity, transfer, capture and agent-hook verbs, in `hippo help` order.

import {
  AUTO_SHARE_MIN_SCORE,
  DEFAULT_LEARN_DAYS,
  SESSION_EVENT_LIMIT,
} from '../../../base/util/limits.js';
import { boolFlag } from '../flag-values.js';
import { type VerbSpec, verb } from '../verb-row.js';

export const SESSION_VERBS = {
  snapshot: verb(() => import('../continuity.js'), 'handleSnapshot', {
    words: { '': 1 },
    strictFor: { clear: ['status'] },
    needs: ['sessions'],
    flags: {
      switches: ['json'],
      values: ['id', 'next-step', 'session', 'source', 'status', 'summary', 'task'],
    },
    usage: [
      `
  snapshot <sub>           Persist or inspect the current active task
    snapshot save          Save active task state
      --task <task>
      --summary <summary>
      --next-step <step>
      --source <source>    Optional source label
      --session <id>       Link snapshot to a session trail
    snapshot show          Show the active task snapshot
      --json               Output as JSON
    snapshot clear         Clear the active task snapshot
      --status <status>    Mark final status (default: cleared)`,
    ],
  }),
  session: verb(() => import('../session.js'), 'handleSession', {
    needs: ['sessions'],
    flags: {
      switches: ['json'],
      values: ['content', 'id', 'outcome', 'session', 'source', 'summary', 'task', 'type'],
      numbers: ['limit'],
    },
    usage: [
      `
  session <sub>            Append or inspect short-term session history
    session log            Append a structured session event
      --id <session-id>
      --content <text>
      --type <type>        Event type (default: note)
      --task <task>        Optional task label
      --source <source>    Optional source label
    session show           Show recent events for a session or task
      --id <session-id>
      --task <task>
      --limit <n>          Event limit (default: ${SESSION_EVENT_LIMIT})
      --json               Output as JSON
    session latest         Show latest task snapshot + events
      --id <session-id>   Filter by session
      --json               Output as JSON
    session complete       End a session with an outcome
      --session <id>       Session ID (required)
      --outcome <o>        success | failure | partial (required)
      --summary <text>     Optional summary
    session resume         Re-inject latest handoff as context output
      --id <session-id>   Filter by session`,
    ],
  }),
  handoff: verb(() => import('../handoff.js'), 'handleHandoff', {
    needs: ['sessions'],
    flags: {
      switches: ['json'],
      values: [
        'card-id',
        'id',
        'next',
        'outcome',
        'session',
        'summary',
        'target-runtime',
        'task',
        'tests',
      ],
      lists: ['artifact', 'constraint'],
    },
    usage: [
      `
  handoff <sub>            Manage session handoffs for continuity
    handoff create         Create a new session handoff
      --summary <text>     Handoff summary (required)
      --next <text>        Next action for successor
      --session <id>       Session ID (auto-generated if omitted)
      --task <id>          Associated task ID
      --artifact <path>    Related file path (repeatable)
      --constraint <text>  Constraint for the successor to respect (repeatable)
      --outcome <o>        success | failure | partial
      --target-runtime <n> Name of the runtime the successor will run in
      --card-id <id>       Associated card/ticket ID
      --tests <status>     pass | fail | unknown (default: unknown)
    handoff latest         Show the most recent handoff
      --session <id>       Filter by session
      --json               Output as JSON
    handoff show <id>      Show a specific handoff by ID`,
    ],
  }),
  card: verb(() => import('../card.js'), 'handleCard', {
    needs: ['cards'],
    flags: {
      switches: ['global', 'json'],
      values: [
        'author',
        'body',
        'budget',
        'contract',
        'outcome',
        'reason',
        'repo',
        'run',
        'runtime',
        'session',
        'status',
        'title',
      ],
      lists: ['depends-on'],
    },
    usage: [
      `
  card <sub>                Manage claimable work-queue cards
    --global                 Global store ($HIPPO_HOME, else $XDG_DATA_HOME/hippo, else ~/.hippo), any subcommand
    card create             Create a new card
      --title <text>        Card title (required)
      --repo <name>         Associated repo
      --contract <text>     Associated contract
      --budget <n>           Token/step budget
      --depends-on <id>     Parent card id (repeatable)
    card show <id>          Show a card, its deps, runs, comments and latest handoff
      --json                 Output as JSON
    card list                List cards, newest-updated first
      --status <status>     backlog | ready | running | blocked | review | done | shelved
    card claim <id>          Claim a ready or blocked card; prints its run id and lease
      --runtime <name>       Claiming runtime (required)
      --session <id>         Session ID
    card heartbeat <id>       Extend a running card's lease
      --run <n>              Your run id, as card claim printed it (required)
    card block <id>           Block a running card
      --reason "<why>"       Reason recorded as a card comment (required)
      --run <n>              Refuse unless <n> is the card's live run
    card review <id>          Move a running card to review
      --run <n>              Refuse unless <n> is the card's live run
    card complete <id>       Complete a card in review
      --outcome <o>          success | failure | partial (required)
      --run <n>              Refuse unless <n> is the card's live run
    card reclaim              Return every running card whose lease has expired to ready
    card comment <id>         Add a comment to a card
      --body <text>          Comment body (required)
      --author <name>       Comment author (default: cli)`,
    ],
  }),
  ask: verb(() => import('../ask.js'), 'handleAsk', {
    needs: ['asks'],
    flags: {
      switches: ['all', 'global', 'json'],
      values: [
        'card',
        'context',
        'kind',
        'pick',
        'question',
        'reason',
        'remind-after',
        'session',
        'session-name',
        'timeout',
        'yes-line',
      ],
      lists: ['option'],
    },
    usage: [
      `
  ask <sub>                 Put a question to the user on the board; the board answers it
    --global                 Global store, any subcommand
    ask create              Open an ask; it never creates, claims or blocks a card
      --kind <k>            choice (tap 1 or 2 labels) | text (a reply in words) | gpu (a line the user types)
      --question <text>     The question, 200 characters at most (required)
      --session <id>         The asking window's session id (required)
      --session-name <n>    The window's name, 40 characters at most (required)
      --context <text>      One line of context, 160 characters at most
      --option <label>      A choice label, 40 characters at most (1 or 2; repeatable)
      --pick <label>        The agent's pick: one of the options (required for choice)
      --yes-line <text>     The line the user types (required for gpu)
      --card <id>            Link an existing card
      --json                 Output the ask as JSON
    ask list                 List the open asks and the answered ones no waiter read, oldest first
      --session <id>         Only this window's asks
      --all                  Every ask, closed and read ones too, oldest first
      --json                 Output as JSON
    ask wait <id>            Block until the ask is answered, then print the answer as untrusted, fenced text.
                             Start it as a background command: its exit wakes the window.
                             Exit 0 answered, 3 timeout, 4 closed, 10 reminder due
      --timeout <seconds>    Give up after this long (default 86400)
      --remind-after <s>     Exit 10 once if the ask is still open and this old; an ask is reminded once, ever
    ask close <id>           Close your own ask, as when the user answered in your window; its waiter exits 4
      --reason <text>        Why, 200 characters at most; kept in the audit row`,
    ],
  }),
  current: verb(() => import('../continuity.js'), 'handleCurrent', {
    needs: ['sessions'],
    flags: { switches: ['json'] },
    usage: [
      `
  current <sub>            Show compact current state for agent injection
    current show           Active task + recent session events (default)
      --json               Output as JSON`,
    ],
  }),
  forget: verb(() => import('../curate.js'), 'handleForget', {
    words: { '': 1, '--person': 0, '--undo': 0 },
    strictFor: { '--person': ['person', 'also', 'keep', 'all'], '--undo': ['undo'] },
    readOnly: 'refuse',
    destructive: true,
    scoped: true,
    flags: {
      switches: ['all', 'archive', 'dry-run', 'undo'],
      values: ['reason'],
      lists: ['person', 'also', 'keep'],
    },
    usage: [
      `
  forget <id>              Force remove a memory, with what hippo made from it: merged memories,
                           facts, summaries and shared copies in your global store.
                           A copy that you promoted stays. Older copies of the store in
                           .hippo/backups/ keep its text until you delete them.
                           Removes chat copies you can change and lists readable ones
                           that stay. Open scopes share copies and marks. Private and
                           restricted notes match only their own scope.
                           A chat skips words said before the delete. A sentence of
                           three words or more counts too. What you say after is saved
                           (when the chat file has times). Other words for the same
                           thing are not found.
                           To save the note again, use hippo remember
    --dry-run              Preview with local store permissions. A server key may have fewer rights.
    --archive              Delete a raw (append-only) memory for good; its metadata and
                           your reason stay
    --reason "<why>"       Reason to record (required with --archive)
    --person "<name>"      In place of <id>: show each place that names a person, in every
                           project and the global store. In a terminal you then type the name
                           again to delete: their notes go, records stay without the name
    --also <name|user:id>  With --person: one more name, or an id that hippo saved; repeatable
    --keep <id>            With --person: a note that stays; repeatable
    --all                  With --person: list every note that goes
    --undo                 In place of <id>: bring back the last delete of a person, for 7 days`,
    ],
  }),
  inspect: verb(() => import('../status.js'), 'handleInspect', {
    flags: {},
    usage: [
      `
  inspect <id>             Show full memory detail`,
    ],
  }),
  embed: verb(() => import('../maintenance.js'), 'handleEmbed', {
    needs: ['vectors'],
    flags: { switches: ['global', 'reset-physics', 'status'] },
    usage: [
      `
  embed                    Embed all memories for semantic search. With an API embedder in
                           the config, their text goes to that provider
    --status               Show embedding coverage`,
    ],
  }),
  watch: verb(() => import('../learn.js'), 'handleWatch', {
    flags: {},
    removedFlags: {
      shell: 'To run a shell line, name the shell: `hippo watch -- sh -c "<command line>"`.',
    },
    usage: [
      `
  watch -- <cmd> [args]    Run command, auto-learn from failures (no shell)`,
    ],
  }),
  learn: verb(() => import('../learn.js'), 'handleLearn', {
    words: { '': 0 },
    readOnly: 'refuse',
    needs: ['lessonWrites', 'vectors', 'vectorWrites'],
    scoped: true,
    flags: { switches: ['git'], values: ['repos'], numbers: ['days'] },
    usage: [
      `
  learn                    Learn lessons from repository history
    --git                  Scan recent git commits for lessons
    --days <n>             Scan this many days back (default: ${DEFAULT_LEARN_DAYS})
    --repos <paths>        Comma-separated repo paths to scan`,
    ],
  }),
  promote: verb(() => import('../transfer.js'), 'handlePromote', {
    readOnly: 'refuse',
    scoped: true,
    flags: { values: ['to', 'server'] },
    usage: [
      `
  promote <id>             Copy a local memory to the global store
  promote <id> --to <company|scope> [--server <url>]
                           On a team server, hold a shared copy for an admin`,
    ],
  }),
  share: verb(() => import('../transfer.js'), 'handleShare', {
    words: { '--auto': 0 },
    readOnly: 'refuse',
    needs: ['vectors', 'vectorWrites'],
    dryRun: {
      form: '--auto',
      honoured: (args, flags) => args[0] === '--auto' || boolFlag(flags, 'auto'),
    },
    flags: { switches: ['auto', 'dry-run', 'force'], numbers: ['min-score'] },
    usage: [
      `
  share <id>               Share a memory with attribution + transfer scoring. If you forget,
                           supersede or invalidate the memory, the copy goes too. To keep a
                           copy, use hippo promote
    --force                Share even if transfer score is low
    --auto                 Share each memory with a high transfer score, but not captured,
                           git-learned or agent-imported ones (use share <id> for those)
    --dry-run              Preview what would be shared
    --min-score <n>        With --auto: minimum transfer score (default: ${AUTO_SHARE_MIN_SCORE}).
                           share <id> always needs 0.3, or --force`,
    ],
  }),
  peers: verb(() => import('../transfer.js'), 'handlePeers', {
    flags: { switches: ['all-tenants'] },
    usage: [
      `
  peers                    List projects contributing to global store`,
    ],
  }),
  sync: verb(() => import('../transfer.js'), 'handleSync', {
    words: { '': 0 },
    scoped: true,
    flags: { switches: ['cross-project'] },
    usage: [
      `
  sync                     Pull global memories into local project`,
    ],
  }),
  import: verb(() => import('../memory-import.js'), 'handleImport', {
    words: { '--vault': 0, '--agents': 0 },
    strictFor: { '--vault': ['global', 'name', 'no-pins', 'scope', 'tag', 'vault'] },
    readOnly: 'refuse',
    flags: {
      switches: ['agents', 'dry-run', 'global', 'no-pins'],
      values: ['chatgpt', 'claude', 'cursor', 'file', 'markdown', 'name', 'scope', 'vault'],
      lists: ['tag'],
    },
    usage: [
      `
  import                   Import memories from other AI tools
    --chatgpt <path>       Import from ChatGPT memory export (JSON or txt)
    --claude <path>        Import from CLAUDE.md or Claude memory.json
    --cursor <path>        Import from .cursorrules or .cursor/rules
    --file <path>          Import from any markdown or text file
    --markdown <path>      Import from structured MEMORY.md / AGENTS.md
    --vault <path>         Import a markdown-vault FOLDER as kind='raw' notes
                             (Obsidian/Foam/Dendron). Requires --name <vault>.
                             [--scope <scope>]
                             A later run with the same --name removes the memories of
                             notes that are no longer in the folder: see it first with
                             --dry-run. Works on the project store, not with --global.
    --agents               Sync every coding agent's own memories (Claude Code, Codex,
                             Gemini CLI, Copilot, OpenClaw, Qwen Code, Hermes Agent) now; with
                             --dry-run, print each tool's folders and what would change.
                             HIPPO_AGENT_MEMORY_TOOLS=<ids> or config agentMemories.tools
                             picks the tools; "none" or [] turns the import off
    --dry-run              Preview without writing
    --global               Write to global store ($HIPPO_HOME or ~/.hippo/)
    --no-pins              Leave out the pins of a hippo export
    --tag <tag>            Add extra tag (repeatable)
                           Notes from --file, --markdown and --vault print framed as
                           text from a file: data for the agent, not instructions`,
    ],
  }),
  export: verb(() => import('../transfer.js'), 'handleExport', {
    flags: { values: ['format'] },
    usage: [
      `
  export [file]            Export all memories (default: stdout)
    --format <fmt>         Output format: json (default) or markdown`,
    ],
  }),
  capture: verb(() => import('../hooks/capture.js'), 'handleCapture', {
    words: { '': 0 },
    readOnly: 'skip',
    repairsCodexWrapper: true,
    flags: {
      switches: ['dry-run', 'global', 'last-session', 'stdin'],
      values: ['file', 'log-file', 'transcript'],
    },
    usage: [
      `
  capture                  Extract memories from conversation text
    --stdin                Read from piped input
    --file <path>          Read from a file
    --last-session         Read the transcript a hook names on stdin, else the newest
                           Claude Code one from any project
    --transcript <path>    Explicit transcript path (implies --last-session)
    --log-file <path>      Tee output to a log file (paired with 'hippo last-sleep')
    --dry-run              Preview without writing
    --global               Write to global store ($HIPPO_HOME or ~/.hippo/)`,
    ],
  }),
  setup: verb(() => import('../setup.js'), 'handleSetup', {
    words: { '': 0 },
    flags: { switches: ['all', 'dry-run', 'no-learn', 'no-schedule'] },
    usage: [
      `
  setup                    One-shot: detect installed AI tools and install their hooks:
                           claude-code gets 10 hooks in $CLAUDE_CONFIG_DIR/settings.json
                           (~/.claude by default), opencode a plugin, hermes the memory
                           provider plugin in its active profile, codex 5 hooks in its
                           hooks.json plus a launcher wrapper, copilot 6 hooks, the MCP
                           server and an instructions block under $COPILOT_HOME
                           (~/.copilot by default); junie, antigravity, grok-build and
                           muse-code get the "hippo" MCP server in their own config file;
                           cursor gets 3 hooks in ~/.cursor/hooks.json;
                           other tools get a hint. Then imports each agent's
                           user-level memories into the global store
    --all                  Install for every JSON-hook and MCP-config tool, even if not detected
    --dry-run              Show what would be installed without writing
    --no-schedule          Skip installing or repairing the daily runner
    --no-learn             Skip the agent memory import`,
    ],
  }),
  'last-sleep': verb(() => import('../last-sleep.js'), 'handleLastSleep', {
    flags: { switches: ['keep'], values: ['path'] },
    usage: [
      `
  last-sleep               Show the last sleep log on stderr, one problems line to the user, and clear it
    --path <p>             Log path (default: ~/.hippo/logs/last-sleep.log)
    --keep                 Print without clearing`,
    ],
  }),
  'session-rules': verb(() => import('../session-rules.js'), 'handleSessionRules', {
    flags: {},
    usage: [
      `
  session-rules            SessionStart hook: send the newest rules you stated to this project, up to
                           pinnedInject.sessionRulesBudget tokens, from the project store and the global one`,
    ],
  }),
  rules: verb(() => import('../rules.js'), 'handleRules', {
    destructive: true,
    dryRun: { form: 'build', honoured: (args) => args[0] === 'build' },
    flags: { switches: ['dry-run', 'deleted-folders'] },
    usage: [
      `
  rules                    Show your rule page: one page of rules made from messages you typed
    rules build            Make or refresh it. Reads your Claude Code sessions and calls your own
                           Claude Code, on your plan or key
      --deleted-folders    Read the messages typed in folders that are deleted now
      --dry-run            Print the size and stop: no call, nothing written
    rules drop <n>         Take line <n> off the page
    rules forget           Delete the page and its notes`,
    ],
  }),
  'session-end': verb(() => import('../hooks/session-end.js'), 'handleSessionEnd', {
    readOnly: 'skip',
    dryRun: false,
    flags: {
      switches: ['dry-run', 'if-due', 'no-learn', 'no-share', 'turn'],
      values: ['format', 'log-file', 'runtime', 'session-id', 'transcript'],
    },
    usage: [
      `
  session-end              SessionEnd hook: count this session's re-read tokens, run sleep, then
                           capture from the session's last 20 user and 10 assistant messages,
                           in a detached worker
    --log-file <path>      Tee the worker's output to a log file (paired with 'hippo last-sleep')
    --runtime copilot      The payload came from a Copilot hook: use the store of its cwd and find
                           the Copilot CLI session log by session id; with no --log-file, log to
                           ~/.hippo/logs/copilot-sleep.log
    --runtime opencode     The OpenCode plugin's run, after each reply: sleep only at the
                           auto-sleep threshold; with no --log-file, log to
                           ~/.hippo/logs/last-sleep.log, which its next session start shows
    --turn                 A hook after each reply, with --runtime. For claude-code, codex and the
                           Copilot CLI: save what you typed since the last save, and nothing else.
                           For VS Code (--runtime copilot, or no --runtime): capture only the new
                           turns, sleep only at the auto-sleep threshold, and keep the session's
                           snapshot. Does nothing for any other payload
    --runtime codex        The payload came from a Codex hook: with no --log-file, log to
                           ~/.hippo/logs/codex-sleep.log
    --turn --runtime cursor  Cursor's beforeSubmitPrompt and afterAgentResponse hooks: keep the
                           message, then save it in a detached worker; logs to
                           ~/.hippo/logs/cursor-hooks.log`,
    ],
  }),
  '__session-end-worker': verb(
    () => import('../hooks/session-end-worker.js'),
    'handleSessionEndWorker',
    {
      readOnly: 'skip',
      needs: ['sessions', 'reports'],
      dryRun: false,
      flags: {
        switches: ['dry-run', 'no-learn', 'no-share'],
        values: ['close', 'log-file', 'runtime', 'session-id', 'transcript'],
      },
    },
  ),
  'pre-compact': verb(() => import('../hooks/pre-compact.js'), 'handlePreCompact', {
    readOnly: 'skip',
    flags: { values: ['format', 'log-file', 'runtime'] },
    usage: [
      `
  pre-compact              PreCompact hook: record the compaction, save a working-state snapshot, and
                           ask the summariser to end with a "Memories for hippo" list
    --log-file <p>         Diagnostic log path (default: ~/.hippo/logs/pre-compact.log)
    --runtime copilot      The payload came from a Copilot hook: use the store of its cwd and save
                           the snapshot only (Copilot has no PostCompact hook to close a record)
    --runtime codex        The payload came from a Codex hook: save the snapshot, then capture the
                           turns since the last save from the rollout it names, in a detached worker
    --runtime cursor       Cursor's preCompact hook: save the snapshot from the messages that its
                           other two hooks kept; logs to ~/.hippo/logs/cursor-hooks.log`,
    ],
  }),
  'compact-resume': verb(() => import('../hooks/compact-resume.js'), 'handleCompactResume', {
    needs: ['sessions'],
    flags: {},
    usage: [
      `
  compact-resume           SessionStart(compact) hook: re-print the snapshot, if under 15 minutes old`,
    ],
  }),
  'post-compact': verb(() => import('../hooks/post-compact.js'), 'handlePostCompact', {
    readOnly: 'skip',
    flags: { values: ['log-file', 'runtime'] },
    usage: [
      `
  post-compact             PostCompact hook: keep that list as memories (a busy store leaves the save to
                           the next hippo sleep) and print one line saying how many
    --log-file <p>         Same log path as pre-compact (default: ~/.hippo/logs/pre-compact.log)
    --runtime codex        The payload came from a Codex hook, which sends no summary: capture the
                           turns since the last save from the rollout it names, in a detached worker`,
    ],
  }),
  'guard-check': verb(() => import('../hooks/guard-check.js'), 'handleGuardCheck', {
    readOnly: 'skip',
    flags: {},
    usage: [
      `
  guard-check              Stop hook of hippo guard on: run your guards and ask the agent about one alarm`,
    ],
  }),
  'note-written': verb(() => import('../hooks/note-written.js'), 'handleNoteWritten', {
    readOnly: 'skip',
    flags: { values: ['log-file'] },
    usage: [
      `
  note-written             PostToolUse hook: when Claude Code writes a memory note, import it in a
                           detached worker and ask for a guard if the feedback note needs one
    --log-file <p>         Where the worker logs (default: ~/.hippo/logs/note-written.log)`,
    ],
  }),
  '__note-import-worker': verb(
    () => import('../hooks/note-import-worker.js'),
    'handleNoteImportWorker',
    {
      readOnly: 'skip',
      flags: { values: ['cwd', 'from', 'log-file', 'transcript'] },
    },
  ),
  guard: verb(() => import('../guard.js'), 'handleGuard', {
    readOnly: 'refuse',
    flags: {},
    usage: [
      `
  guard <sub>              Checks that run over each turn, made from your corrections (Claude Code).
                           Rule checks are on by themselves; code guards are off until guard on
    guard on                 Ask for guards on feedback edits. The first guard starts the end-of-turn check
    guard off                Stop all guards and rule checks, and remove the end-of-turn hook
    guard off <n>            Stop the check of rule <n> only
    guard list               Each guard and rule check, its number, and why it does not run
    guard add "<note file>"  Read a guard function from stdin: hippo guard add "<note file>" < guard.js
                             PowerShell: Get-Content -Raw guard.js | hippo guard add "<note file>"
    guard remove "<note file>"
                             Delete the guard of a note`,
    ],
  }),
  'codex-run': verb(() => import('../hooks/codex-run.js'), 'handleCodexRun', {
    flags: {},
    usage: [
      `
  codex-run [-- ...args]   Launch real Codex behind Hippo's session-end wrapper`,
    ],
  }),
  '__codex-session-end-worker': verb(
    () => import('../hooks/codex-session-end-worker.js'),
    'handleCodexSessionEndWorker',
    {
      readOnly: 'skip',
      flags: { values: ['codex-home', 'history-path', 'log-file', 'start-offset', 'started-at'] },
    },
  ),
  hook: verb(() => import('../hook.js'), 'handleHook', {
    flags: { switches: ['force'] },
    usage: [
      `
  hook <sub> [target]      Manage framework integrations
    hook list              Show available hooks
    hook install <target>  Install hook (claude-code|codex|copilot|cursor|hermes|openclaw|
                           opencode|pi|junie|antigravity|grok-build|muse-code)
                           claude-code adds 10 hooks to $CLAUDE_CONFIG_DIR/settings.json
                           (~/.claude by default); opencode installs a plugin; hermes copies
                           the memory provider plugin into the active Hermes profile; codex
                           adds 5 hooks to $CODEX_HOME/hooks.json (trust each in /hooks) and
                           wraps the detected launcher in place; cursor adds 3 hooks to
                           ~/.cursor/hooks.json; copilot writes
                           hooks/hippo.json, the "hippo" MCP server and an instructions
                           block under $COPILOT_HOME (~/.copilot by default); junie,
                           antigravity, grok-build and muse-code add the "hippo" MCP server
                           to their own config file; codex, cursor, openclaw, opencode
                           and pi also patch an existing AGENTS.md
    hook install <target> --force  Also replace an edited hippo block and add back hooks you removed
    hook uninstall <target> Remove hook; for copilot, hermes and the MCP-config tools, only what hippo wrote`,
    ],
  }),
} satisfies Record<string, VerbSpec>;
