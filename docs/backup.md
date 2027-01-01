# Back up a store and get it back

Back up two stores: `.hippo/` in your project, and the store that all projects share, which is
`~/.hippo/`, or `$HIPPO_HOME` (`$XDG_DATA_HOME/hippo` when only that is set).

**Never copy `hippo.db` with a plain copy while something writes.** Such a copy can miss memories, and
nothing says so.

A backup holds your memories as plain text. It can also hold what you typed, text that you forgot later,
and keys. Let nobody else read it.

Run each command in the project folder. On Windows, use Git Bash. For the shared store, go to the folder
that holds it (your home folder for `~/.hippo/`). Write its folder name where a command says `.hippo`,
and `./shared-` where a command says `../`.

## Way 1: stop, then copy the whole folder

Close your agents, and stop `hippo serve` and `hippo dashboard` if they run. Wait a few minutes:
hippo goes on saving after an agent closes. Its daily run starts at 06:15. Then pack the folder:

```bash
(umask 077 && b=../hippo-backup-$(date +%Y%m%d-%H%M%S) && mkdir "$b" && tar -czf "$b/files.tgz" .hippo && echo "saved in $b")
```

## Way 2: copy the store while it runs

This packs the other files first, then asks SQLite for a whole copy of the database. The copy holds every
memory that was saved before the command started:

```bash
(umask 077 && b=../hippo-backup-$(date +%Y%m%d-%H%M%S) && mkdir "$b" && { tar -czf "$b/files.tgz" --exclude='hippo.db*' .hippo || [ $? = 1 ]; } && node --no-warnings -e "new (require('node:sqlite').DatabaseSync)('.hippo/hippo.db', { readOnly: true, timeout: 5000 }).prepare('VACUUM INTO ?').run(process.argv[1])" "$b/hippo.db" && echo "saved in $b")
```

`file changed as we read it` is no problem here: the memories come from the copy of the database. Both ways
end with `saved in` and the name of a new folder. No such line? Then you have no backup: run the command
again.

## Restore

Stop everything as in way 1. Move the present folder away whole. Never delete it and never copy over
it. If it is already gone, skip this command:

```bash
mv .hippo ../hippo-before-restore-$(date +%Y%m%d-%H%M%S)
```

Then put the backup in its place. Write the name of your backup folder in the first line:

```bash
b=../hippo-backup-20270102-091500
(umask 077 && test ! -e .hippo && tar -xzf "$b/files.tgz" && if [ -e "$b/hippo.db" ]; then cp "$b/hippo.db" .hippo/hippo.db; fi && echo "restored")
```

This brings the store back as it was at the backup. What you saved after it is not in it; the folder
that you moved away still has it.

Is `.hippo/` in git? `git status` can now show its files as deleted or changed. Do not commit that.
`git restore .hippo` puts the committed files back. A later `hippo init` reads in the memory files that
the store lacks, also those saved after the backup.

## Check

`hippo doctor` should end with `No failures.` Then search for a memory that you know:

```bash
hippo doctor
hippo recall "how do we deploy"
```

A project folder with no git remote and no `.hippo-project.json` can get a new name in the shared store
when it was renamed, moved or made again before the restore. After that `hippo recall`, the name is the
`id` in `.hippo/hippo-folder.json`. `hippo projects --global` shows the old one.
`hippo projects merge <old> <new> --global --apply` moves its memories in the shared store to the new
name.

Try a restore before you need one. We ran these commands on Linux and on Windows with Git Bash,
not on macOS, and we did not try a cloud disk or a power cut.
