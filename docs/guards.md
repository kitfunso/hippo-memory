# Guards and rule checks

hippo can check the finished work of each turn against what you corrected. It works with Claude Code only.
When something matches, the agent gets one question before the turn ends.

There are two kinds:

| | Rule check | Code guard |
|---|---|---|
| Made from | a line of your [rule page](../README.md#your-rule-page) | a Claude Code memory note with `type: feedback` |
| What it is | data in a fixed form, which hippo reads and runs itself | a JavaScript function that your agent wrote |
| Made by | `hippo rules build` | your agent, when hippo asks |
| On by default | yes | no: `hippo guard on` |

## Rule checks

`hippo rules build` asks your own Claude Code for a check for each line that has no answer yet, 15 lines
in one call. A check exists only when plain text can show the mistake, for example a push to `main`. A rule
about tone or judgement gets none. Each check comes with made-up turns, some that break the rule and some that
keep it. hippo runs the check on all of them and drops one that finds no break or asks about good work. It
also drops a check that holds an e-mail address or a home folder. A failed call keeps the page, and the next
build asks again. A line that a new build leaves the same keeps its answer.

The checks run from the next turn once Claude Code has hippo hooks. hippo says so in one line, at the end
of the build and once more when you start your next chat:
`hippo now checks rule 3 at the end of each reply: "Never push straight to main". Stop it: hippo guard off 3`

A chat start names each new check once. With more than three new checks, the line names three and counts
the rest. A scripted chat (`claude -p`) does not show or use up the line. A check for one project is named
in a chat of that project.

**What a check reads.** The agent's last message without code, quoted words and quoted lines; the shell
commands of the turn; the messages of its commits; and the files of this project that the turn changed. Of
a picture it gets only the path, and only when the picture is new.
It does not read files or commits of other repos, temporary folders, or Claude Code's own folder.

**Your own order comes first.** Most checks look at what you typed in that turn and stay silent when you
ordered the thing there. When you ordered it in other words, hippo asks. The agent has the whole chat and
can answer "Ordered:". Then the work stays as it is, and the check stays on.

**Which checks run.** Those of the lines that your session of this project is shown, on the same terms as
the page: none with another tenant, a shared global store, or `pinnedInject.enabled` false.

**The question** names the rule, the words you typed and what was found. The agent gives one of three answers:

- "Broken:" and mends it.
- "Ordered:" and the words with which you asked for it. Nothing changes.
- "Not broken:" and why. One "Not broken" turns that check off for good. State the rule again and build
  again to start a new one.

**To stop one check** and keep its rule on the page: `hippo guard off <n>`. `hippo guard list` shows the
numbers. It stays off through later builds. State the rule again and build again to start a new one. A
build can change the numbers, so the command names the rule that it stopped.

**To remove a check** with its line: `hippo rules drop <n>`, or `hippo rules forget` for all.

A check runs under a time limit. A check that is too slow, or cannot be read, asks nothing, and
`hippo doctor` names its rule. A check is never made or run from a file that Git brought, a shared store,
or a note: only from the page that a build on this computer wrote to your global store.

## On and off

- `hippo guard off` stops both kinds and removes the check at the end of a turn. Later builds leave it off.
- `hippo guard off <n>` stops the check of one rule.
- `hippo guard on` turns both kinds on. Code guards run only after it.
- `hippo guard list` shows each guard and each rule check, with its questions and answers.
- With no guard to run and no check to run, hippo keeps no hook at the end of a turn and starts no process.

# Code guards

A guard is a small check, made from one correction you gave. A correction here means a Claude Code memory
note with `type: feedback`. A guard runs only in sessions of the project its note belongs to.

## Start and stop

- `hippo guard on` enables code guards. They are off by default. Adding the first guard installs one
  Stop hook in Claude Code, and rule checks share it.
- The hook stays while a rule check can ask, or a guard is live, its note has changed, or hippo cannot
  read the guard or note. When none of these holds, hippo removes the hook.
- Run `hippo guard on` again to restore a missing check. If hippo says the note hook is missing,
  run `hippo hook install claude-code` to get requests.
- `hippo guard off` and `hippo hook uninstall claude-code` both stop requests and remove the hook.
- Run `hippo guard off` before you delete hippo by hand.

## What you see

**A request.** When the agent writes or edits a feedback note, hippo asks it right away to make
a guard once it finishes your task. You do not see the request in the chat. The agent saves the
guard with `hippo guard add`, or says in one line that no script can see the mistake. hippo asks
once per text of a note. Three edits in one turn can bring three requests.

**A question.** A guard returns a message. hippo stops the end of the turn once and asks the agent
whether the turn broke your correction. The agent's first line says "Broken:" and what it will fix, or
"Not broken:" and why.

A guard sees each changed file by its path from the top of its git repository, with forward slashes
(`src/app.py`). A file outside a repository has its full path.

A guard can be wrong. After one "Not broken" answer hippo turns that guard off. Add it again to restart it.
One turn gets 3 questions at most, guards and rule checks together, and 3 requests. A rule asks once
in a turn. A guard made during a turn does not run in that turn. After a request, no guard and no rule
check runs again in that turn.

After a question, the last message on the screen is the short answer to hippo.
Your real reply is above it.

## See and remove

- `hippo guard list` shows each guard, its note, its questions and answers, and why it does not run.
  It shows each rule check too.
- `hippo guard add "<note file>" < guard.js` saves a guard. It replaces the old one for that note.
  In PowerShell use `Get-Content -Raw guard.js | hippo guard add "<note file>"`.
- `hippo guard remove "<note file>"` deletes a guard.

A guard does not run when its note changed, its note is gone, or it is off. Add it again to restart it.
When the note is gone, you cannot add the guard again until the note is back.

## What hippo keeps on disk

All of it is in the `guards` folder of your global hippo folder.

- `<id>.js`: one file for each guard. The first line names the note.
- `on` marks code guards as enabled, and `off` keeps both kinds off. `hook.lock` keeps two commands
  from changing the hook at once.
- `log.jsonl`: one line for each question, answer, request, check that did not finish, check that a chat
  start named and check that you stopped. It holds no text of your work or your notes.

A rule check has no file of its own: it stands on its line in `rule-page.json`.

A guard is code that runs on your computer. It runs in a child process with no right to files or
processes, no environment variables of yours, and no `import()`.

## Known limits of rule checks

- A check only matches text. It cannot tell what a command was for, so a command that ran in another
  folder counts too.
- The agent can misread a short order and change the work back. In our test it left the ordered work alone
  in 25 of 30 such turns.
- An order counts for the whole turn. When you name the thing for another reason, the check can miss a
  break in that turn.
- hippo knows "not", "never" and "no" in English only. In another language a ban that you type again can
  count as an order for that turn.
- In a command, quoted text is read too: `echo "git push origin main"` can be asked about.
- A turn with very much work, or several slow checks, can use up the time. Later checks then ask
  nothing for that turn, and `hippo doctor` counts the turn.
- Two lines made from one sentence you typed share one "Not broken" and one `hippo guard off <n>`.
- A session outside a project gets the checks of every line, as it is shown every line.
- `hippo forget --person` changes the words of a rule, so a rule answered "Not broken" can ask again.
- A check made from a rule you typed runs on turns that start after that message.
- "Not broken" counts when it is the agent's last message. When the agent goes on working after it,
  the check can ask again in a later turn.
- A block of code moved from one file to another counts as added lines.
- `hippo setup` and `hippo init` do not add the hook for checks. The next build, `hippo guard on` or
  `hippo hook install claude-code` does.
- When you delete `rule-page.json` by hand, the hook can stay. `hippo rules forget` removes it.
- A build still writes checks after `hippo guard off`, so that `hippo guard on` has them.
- With the hippo plugin on, the next build adds the hook again unless you typed `hippo guard off`.
- After `pinnedInject.enabled` goes back to true, the hook returns at the next build or `hippo guard on`.
- No check runs in agents other than Claude Code.
- The limits below about turns, files and git apply to rule checks too. When a check and a guard both
  read git at one stop, each has its own 5 seconds.

## Known limits of code guards

- Only Claude Code notes get guards. A correction saved only with `hippo remember` gets none.
- If the store is busy when the agent writes a note, hippo skips the request. It tries again
  the next time the agent writes that note.
- Two hippo homes can share one Claude Code settings file, and then they share one hook. These
  remove it for both: `hippo guard off` and `hippo hook uninstall claude-code` in either home, and
  a home with a rule page or guards on and nothing to run. Run `hippo guard on` in the other home to
  put it back.
- A correction that you retire only in hippo keeps its guard. Delete or edit the note, or remove the guard.
- A memory folder set with `autoMemoryDirectory` outside Claude's `projects` folder gets no guard.
- A turn that you interrupt, or that ends at a usage limit, gets no check.
- A turn in which hippo asks for a guard gets no check. hippo misses any mistake in that turn.
- A guard that fails on a turn asks nothing. The hook writes one warning, and `hippo guard list`
  still says `live`.
- All git calls of one check share 5 seconds. On a slow PC, or in a long turn over many repos, hippo
  can miss commits and shell changes.
- The 5 seconds do not include the call that finds the main checkout of a linked worktree or a
  subfolder. That call has its own limit of 10 seconds. When it runs out, the guards of that
  project do not run in that check.
- hippo looks up at most 5,000 file names from the commands of a turn, the newest commands first.
- hippo reads only the first 60 files in each git patch.
- hippo reads the newest 10 commits of a turn at most.
- A commit that you rebase or squash in the same turn can count two times.
- hippo sees a file that the shell changed when a command of the turn names it, it lies in a git
  repo and git does not ignore it. It does not see a file that a script changed and no command
  names, or a file that the shell deleted.
- Lines of a file that only the shell changed count as added when they were not committed before
  the turn.
- For a file that a file tool also changed, hippo does not see what the shell wrote to it before.
  For a file over about 10,000 characters, hippo also does not see lines that the shell added to it
  after the file tool.
- In a small file, a shell command or a formatter can take out a line between two edits of the
  file tools. That line stays in `added`, although `after` does not hold it.
- An edit made after `git add` and before the commit of the same file is not checked.
- Before the first commit in a repository, hippo misses a file written only by the shell once you stage it.
- In a folder that you opened through a symbolic link, a file can count two times.
- Claude Code records no old text for a file over about 10,000 characters that a file tool edited.
  A guard gets the new text from the disk and no old text. A guard that compares the two stays
  silent on such a file.
- A guard gets no text of a file over 400,000 characters, of a binary file, or of a long file saved
  again after the turn. `hippo doctor` counts the turns where a guard could not look.
- In a file over about 10,000 characters, a change that something other than the file tools takes
  back can still count when one of its lines stands elsewhere in the file. An edit that only removes
  lines does not count when the same lines stand elsewhere in the file. A check can miss a
  changed line when a formatter rewrites the only added line and the removed line also stands
  elsewhere in the file.
- A file name with no dot and no slash (`Dockerfile`) counts only when a command redirects into it.
- A note that only the shell wrote gets no request.
- hippo does not see a sub-agent's edits (a file counts when a command of the main chat names it),
  or a commit whose number the turn never shows (`git commit -q`). When hippo sees a later commit
  of the same file, it also does not check the edits that went into the unseen one.
- A guard whose false alarms never get the answer "Not broken" does not turn off by itself.
- Another Stop hook that stops the same turn can answer first. hippo counts that as "kept".
- A compaction inside a long turn can hide the first steps of that turn.
- The log has no size limit.
- A commit that another window made in the same repo during the turn counts as this turn's when the
  turn shows its number, for example in `git log`.
- Work that a slash command starts is not checked when you typed nothing before it in that session.
- A scripted chat (`claude -p`) gets no question or request unless you set `HIPPO_CAPTURE_SCRIPTED=1`.
- hippo does not read the commits that `git revert`, `git cherry-pick` or `git am` make.
- A file that `git mv` renamed, in a commit, counts as a new file.
- hippo does not follow a path with `~` in a shell command, or a path in a shell variable.
- In a tab-indented file over about 10,000 characters, a removed line can show two spaces for each
  tab.
- A guard cannot reach files or start programs. No one has proved the sandbox against code written
  to attack it. Read a guard that your own agent did not write.
- When you save a file yourself after the turn ended and before the check reads it, hippo does not
  see what the shell did to that file in the turn.
