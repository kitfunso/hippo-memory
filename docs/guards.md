# Lesson guards

A guard is a small check, made from one correction you gave. hippo runs it over the work of each turn.
It works with Claude Code only.

A correction here means a Claude Code memory note with `type: feedback`.
A guard runs only in sessions of the project its note belongs to.

## Start and stop

- `hippo guard on` enables lesson guards. They are off by default. With no guards, hippo starts
  no process at the end of a turn. Adding the first guard installs one Stop hook in Claude Code.
- The hook stays while any guard is live, its note has changed, or hippo cannot read the guard or
  note. Removing the last guard removes the hook. If the last guard turns off or loses its note,
  the next check removes the hook.
- Run `hippo guard on` again to restore a missing check. If hippo says the note hook is missing,
  run `hippo hook install claude-code` to get requests.
- `hippo guard off` and `hippo hook uninstall claude-code` both stop requests and remove the check.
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
One turn gets 3 questions and 3 requests at most. A guard made during a turn does not run in that turn.
After a request, no guard runs again in that turn.

After a question, the last message on the screen is the short answer to hippo.
Your real reply is above it.

## See and remove

- `hippo guard list` shows each guard, its note, its questions and answers, and why it does not run.
- `hippo guard add "<note file>" < guard.js` saves a guard. It replaces the old one for that note.
  In PowerShell use `Get-Content -Raw guard.js | hippo guard add "<note file>"`.
- `hippo guard remove "<note file>"` deletes a guard.

A guard does not run when its note changed, its note is gone, or it is off. Add it again to restart it.
When the note is gone, you cannot add the guard again until the note is back.

## What hippo keeps on disk

All of it is in the `guards` folder of your global hippo folder.

- `<id>.js`: one file for each guard. The first line names the note.
- `on` marks guards as enabled. `hook.lock` keeps two commands from changing the hook at once.
- `log.jsonl`: one line for each question, answer and request. It holds no text of your work or your notes.

A guard is code that runs on your computer. It runs in a child process with no right to files or
processes, no environment variables of yours, and no `import()`.

## Known limits

- Only Claude Code notes get guards. A correction saved only with `hippo remember` gets none.
- If the store is busy when the agent writes a note, hippo skips the request. It tries again
  the next time the agent writes that note.
- Two hippo homes can share one Claude Code settings file, and then they share one hook. These
  remove it for both: `hippo guard off` and `hippo hook uninstall claude-code` in either home, and
  a home with guards on and no guard to run. Run `hippo guard on` in the home with the guards to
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
