# Hippo + Codex (OpenAI) Integration

Hippo puts memory into Codex requests through Codex's own [hooks](https://learn.chatgpt.com/docs/hooks). Its `Stop` hook saves what you typed when a reply ends. The rest of the session's end (the agent's words, the sleep, the digest) still goes through an opt-in launcher wrapper.

## What the Codex integration does

Hippo's Codex integration does three things:

1. Patches `AGENTS.md` in the current project if it exists. The block tells the agent that the prompt hook injects pinned rules and matching memories, so it runs `hippo context --auto` at the start of a task only when no hippo memory block has appeared in the session. It also asks for `hippo remember` when something goes wrong or when it learns something that should outlive the session, leaving out secrets and personal details. Without the wrapper, the block also asks for a `hippo capture` summary at session end.
2. Adds five memory hooks to Codex's `hooks.json` (see below), so up to 5 memories that match each prompt, and your pinned memories with the first one, arrive without the model having to run a command, and what was said before a compaction and what you typed before a reply is saved.
3. Only if you opt in, wraps the detected `codex` launcher in place and writes metadata in `~/.hippo/integrations/codex.json`.

## Memory hooks

`hippo hook install codex`, and `hippo setup` when it finds Codex, add these five groups to `$CODEX_HOME/hooks.json`, else `~/.codex/hooks.json`. `hippo init` adds them too when Codex is installed (that folder exists) and the project has `AGENTS.md` or `.codex`; it never creates the folder.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "hippo context --pinned-only --include-recent 5 --format additional-context",
            "commandWindows": "hippo.cmd context --pinned-only --include-recent 5 --format additional-context",
            "timeout": 15
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "matcher": "compact",
        "hooks": [
          {
            "type": "command",
            "command": "hippo compact-resume",
            "commandWindows": "hippo.cmd compact-resume",
            "timeout": 30
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "hippo pre-compact --runtime codex",
            "commandWindows": "hippo.cmd pre-compact --runtime codex",
            "timeout": 30
          }
        ]
      }
    ],
    "PostCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "hippo post-compact --runtime codex",
            "commandWindows": "hippo.cmd post-compact --runtime codex",
            "timeout": 30
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "hippo session-end --turn --runtime codex",
            "commandWindows": "hippo.cmd session-end --turn --runtime codex",
            "timeout": 30,
            "async": true
          }
        ]
      }
    ]
  }
}
```

- The `UserPromptSubmit` hook runs the same command as Claude Code's, which sends your pinned memories plus up to 5 that fit the prompt, by shared words or, with the local embedder, by meaning. With `{"pinnedInject":{"promptRecall":false}}` it sends the five most recent ones instead (`--include-recent 5`). Codex adds its output to the request as developer context and, as with Claude Code, a block that has not changed since the session's last prompt is skipped.
- The `SessionStart` hook runs only when a session starts after a compaction (`matcher` is applied to the start source). It marks the session so the next prompt sends that block again, since the compaction dropped it. It also prints the task snapshot that the `PreCompact` hook saved, if that is under 15 minutes old.
- The `PreCompact` hook saves a task snapshot from the session's transcript, then starts a detached worker. The worker saves the rules, decisions and typed messages since the last save, by the same capture as every other host. The `PostCompact` hook starts that worker again: it saves what a busy store refused the first time, and whatever the transcript gained since, such as a summary that Codex wrote. No message is saved twice, and a later save by the wrapper skips what is there.
- The `Stop` hook runs when a reply ends. It starts a detached worker that saves the rules, decisions and messages you typed since the last save, and nothing of the agent. `async` lets Codex go on at once. The worker writes a line to `~/.hippo/logs/codex-sleep.log` only when a save fails, and the next reply or the session's end reads the same words again.
- Codex's page says the transcript format is not a stable interface and that `transcript_path` can be null. When hippo cannot read the transcript, the hook saves nothing and the turn goes on. It saves nothing for a sub-agent or for `codex exec` either, since a program wrote those prompts; `HIPPO_CAPTURE_SCRIPTED=1` turns `codex exec` back on. Each hook run adds a `codex PreCompact:` or `codex PostCompact:` line to `~/.hippo/logs/pre-compact.log` that says whether the save started, or why not. The worker writes to `~/.hippo/logs/codex-sleep.log`; `hippo last-sleep --path ~/.hippo/logs/codex-sleep.log` shows it.
- **Codex asks you to trust each new hook once.** Codex skips a hook it has not reviewed, so open `/hooks` in Codex after installing and trust each one. An update of hippo that adds a hook needs your trust for the new one; `hippo setup`, `hippo init` or `hippo hook install codex` adds it, and `hippo doctor` names a hook that is missing. `hippo doctor` reports whether the hooks are in the file, warns when the file is not valid JSON, and repeats this reminder; hippo never writes Codex's trust settings for you.
- What has been seen: the per-prompt hook, run by Codex 0.153.4, put hippo's block into the request Codex sent as developer context. The `compact`, `PreCompact` and `PostCompact` hooks ran in Codex 0.177.3 on Windows after `/compact`, with a local model, and saved the typed rule. On Windows, Codex waits for the save to finish: one of two compactions hit the old 10-second limit, so `PostCompact` now has 30, a limit not yet watched. The `PostCompact` save also stored lines from Codex's own summary, among them rewordings of the typed rule. The `Stop` hook was watched on 30 December 2026: Codex 0.177.3 on Linux, normal screen, hook installed by `hippo hook install codex`. The typed decision was in the store after the reply, and the process was then killed. On Windows, Codex 0.177.3 ends the turn at once while a `Stop` hook with `async` still runs. Not watched: automatic compaction and Codex's background (daemon) mode.
- The prompt hook may take 15 seconds and the others 30, so a busy computer does not cut them off. Sending a message waits at most 15 seconds for hippo, the first message after a compaction also at most 30 for the start hook, and each compaction step at most 30. A normal moment takes as long as before. Hippo does not edit hooks you already have, so an older install keeps 5 and 10 seconds. For the new limits, run `hippo hook uninstall codex` in a folder with no `AGENTS.md` (it takes hippo's block out of that file too), then `hippo hook install codex`, and trust the hooks again in `/hooks`. Those two commands do more than change the numbers. The install wraps the `codex` command it finds, which turns on session capture, even if you had no wrapper before. It also puts back all of hippo's Codex hooks with hippo's limits, also one you had removed or set yourself. To change only the numbers, edit the `timeout` values in Codex's `hooks.json` by hand (15 for `UserPromptSubmit`, 30 for the others) and trust those hooks again.
- `commandWindows` runs `hippo.cmd`, because Codex runs hooks through PowerShell on Windows, where the execution policy can block npm's `hippo.ps1`.
- Hippo merges into an existing file, keeps every hook that is not its own, and only ever appends. Installing again changes nothing, and hippo never rewrites an entry, since Codex treats a changed command as a new hook to trust. A file that is not valid JSON is left alone with a warning.
- `hippo hook uninstall codex` removes hippo's five exact commands and nothing else: a group of yours that also holds one keeps your handlers, and a hook of yours that runs some other hippo command stays. Codex keys trust to each hook's position in the file, so a hook of yours listed after hippo's may ask to be trusted again.

The wrapper starts the real Codex binary, waits for the session to exit, then spawns a detached Hippo worker that runs:

1. `hippo sleep`
2. `hippo capture --last-session --transcript <codex session file>`

Both commands tee output to `~/.hippo/logs/codex-sleep.log`.

On the next wrapped Codex start, Hippo prints that log via `hippo last-sleep` before launching the real Codex process, so you can see what was consolidated. When the last sleep failed or a compaction summary was set aside, the wrapper also prints one line that points you to `hippo doctor`.

## Install and updates

Hippo never wraps Codex on its own (issue #133). `hippo init` prints the opt-in command. To turn on session capture, run:

```bash
hippo hook install codex
```

It adds the memory hooks too. With no `codex` launcher on `PATH`, it adds the hooks, says so, and leaves capture off.

`hippo setup` also adds the hooks and wraps Codex when it detects it. After you opt in, a Codex update can put the real binary back over the wrapper, so routine Hippo commands re-apply it; they never apply it for the first time, and installing or updating the package runs no script. They only touch the files the installer recorded, and a record that names any other path is left alone with a warning. `HIPPO_SKIP_AUTO_INTEGRATIONS=1` stops the re-apply and stops `hippo init` from writing any agent file or hook, the Codex hooks included, and `hippo hook uninstall codex` restores the original launcher and removes the hooks.

Hippo renames the original launcher to a sibling backup such as `codex.hippo-real.cmd` or `codex.hippo-real.exe`, then drops a wrapper at the command path that users already invoke. No extra `PATH` step is required. When the launcher already holds the wrapper of another hippo that is still on disk and this home folder has no record of it (a container that shares the `PATH` folder, a second user profile), the install leaves every launcher file as it is and says so, and the uninstall in this home removes only its record. A second uninstall there, with no record left, puts the real Codex back for every home. If an upgrade or a removal of hippo takes away the folder the wrapper runs from, the wrapper starts the real Codex without hippo and prints the repair, `hippo hook install codex`.

## Session source

Hippo captures Codex sessions from the real session transcript files under `$CODEX_HOME/sessions/` (default `~/.codex`), not just from `history.jsonl`.

The wrapper records the `history.jsonl` byte offset at launch, finds the new `session_id` written during that run, resolves the matching transcript file in `$CODEX_HOME/sessions/...`, and feeds that transcript to `hippo capture --last-session`.

This gives Hippo access to both user messages and assistant responses from the Codex rollout transcript.

## Notes

- This wrapper path is specific to Codex. Claude Code keeps using its `SessionStart`/`SessionEnd` hooks, and OpenCode keeps using its plugin.
- The wrapper passes your arguments to Codex unchanged and adds nothing to the prompt, so memory reaches the request once, through the `UserPromptSubmit` hook.
- OpenClaw keeps using the Hippo plugin path, not the Codex wrapper.
- If no local `.hippo/` store exists in the working directory, Hippo cannot consolidate project memory there. Run `hippo init` inside the repo first.
