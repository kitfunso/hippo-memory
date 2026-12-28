# Hippo + OpenClaw Integration

## Native plugin (recommended)

Install the native OpenClaw plugin directly from npm:

```bash
openclaw plugins install hippo-memory
openclaw plugins enable hippo-memory
```

OpenClaw asks twice before it installs: for the npm source and for the plugin's
capabilities. In a script, with no terminal to ask on, the install stops with an
error; add `--force --accept-capabilities`.

This loads Hippo as a real OpenClaw plugin instead of relying only on prompt hooks.
The plugin resolves memory from the active workspace by default, so it uses the
workspace `.hippo/` store and automatically merges your shared `~/.hippo/` memory
during `recall` and `context`.

If you enable `autoSleep` in the plugin config, a session that made 10 or more
new memories starts `hippo sleep` when it ends. The sleep runs in a detached
background worker, so the session can end immediately.

Daily cadence is separate. `hippo init` registers the workspace and installs a
single machine-level daily runner that sweeps every registered Hippo project at
6:15am. OpenClaw retrieval stays query-driven: the current workspace store and
the shared global store are searched together.

Recommended split:

- `autoContext: true` for session-start retrieval
- `autoLearn: true` for filtered in-session error capture
- `autoSleep: false` if you prefer a daily scheduler and zero session-end work
- `autoSleep: true` if you want consolidation after each session with 10 or more new memories, without blocking exit

## Auto-install (recommended)

If your project has an `AGENTS.md`, `hippo init` adds one hippo block to it, which every agent that reads the file shares. It never creates the file. To get the OpenClaw wording of the block, use the manual install below.

```bash
cd my-project
hippo init
#    Auto-installed codex hook in AGENTS.md
```

## Manual install

```bash
hippo hook install openclaw
```

Use this hook path if you want lightweight prompt injection without installing the
native plugin.

This appends a `<!-- hippo:start -->` ... `<!-- hippo:end -->` block to `AGENTS.md`:

````markdown
## Project Memory (Hippo)

At the start of every session, run:
```bash
hippo context --auto --budget 1500
```
Read the output before writing any code.

On errors or unexpected behaviour, record it right then, while you work,
never as a closing step:
```bash
hippo remember "<description of what went wrong>" --error
```

When you learn something that should outlive this session (a decision and
its reason, a user preference, a lesson), record it right then, while you
work, never as a closing step. Leave out secrets and personal details:
```bash
hippo remember "<what you learned and why>"
```

When ending a session, capture a brief summary:
```bash
echo '<decisions, errors, lessons: 2-5 bullets>' | hippo capture --stdin
```
````

To remove: `hippo hook uninstall openclaw`

## OpenClaw Skill (alternative)

If you prefer using OpenClaw's skill system instead of patching AGENTS.md, create this file:

**`~/.openclaw/skills/hippo/SKILL.md`**

```markdown
# Hippo Memory Skill

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.

## When to activate

Always. Every session.

## Session start (MANDATORY)

Before doing any work, load relevant context:

hippo recall "<task description from user message>" --budget 3000

Use the output as direct context. Do not summarize or skip it.

## During the session

When you learn something worth keeping:
hippo remember "<lesson in 1-2 sentences>"

When you hit an error or discover a gotcha:
hippo remember "<what failed, why, how fixed>" --error

When the user says "remember this" or "save this":
hippo remember "<what they said>" --pin

## Session end

After completing work:
hippo outcome --good   # if recalled memories helped
hippo outcome --bad    # if recalled memories were irrelevant

If 10+ new memories were created this session:
hippo sleep
```

## Multi-repo git learning (cron)

Set up a weekly cron to scan all your repos:

```bash
hippo learn --git --repos "$HOME/repo1,$HOME/repo2,$HOME/repo3" --days 7
hippo sleep
```

This extracts lessons from fix, revert, bug, refactor, perf, chore and breaking commits across all repos and consolidates them. `gitLearnPatterns` in `.hippo/config.json` sets the list.

## Global memory

To share memories across all projects:

```bash
hippo init --global
hippo remember "API key rotation happens quarterly" --global
hippo recall "api keys" # searches this project, plus global notes of no project
```
