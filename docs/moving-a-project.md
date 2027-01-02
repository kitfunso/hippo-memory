# Move a project's memory to a new computer

Hippo keeps a project's memories in one folder, `.hippo/`. Copy the whole folder
and every memory arrives with its pin, date, tags and source, and searches of that
project's memories give the same results.

We checked this with hippo 3.40.0 on a real project with 1,223 memories. We moved
it to a new user folder and a new path on Windows. All 1,223 memories kept those
four fields, and 10 of 10 searches gave the same first five results.

## On the old computer

1. Close your agents, and stop `hippo serve` and `hippo dashboard` if they run.
   Nothing must write to the store while you copy it.
2. In the project folder, write down **Total memories** and **Pinned**:

   ```bash
   hippo status
   ```

   If it says `No hippo store`, the project has no folder of its own. Its memories
   are in the shared store, `~/.hippo/`, and these steps do not move that one.

3. Pack the folder into a file next to the project, so that git does not see it:

   ```bash
   tar -czf ../project-memory.tgz .hippo
   ```

The file holds your memories as plain text. Send it only by a route you trust.

## On the new computer

1. Install the same hippo version or a later one. `hippo --version` shows it.

   ```bash
   npm install -g hippo-memory
   ```

2. Clone or copy the project, and put `project-memory.tgz` next to the project
   folder. Close your agents here too.
3. Does the project folder already have a `.hippo/` folder? It holds the memories
   that you made on this computer, and the moved store does not have them. Export
   them, then move the folder away. Never unpack over it.

   ```bash
   hippo export ../this-computer.json
   mv .hippo ../hippo-before-move
   ```

4. Unpack the file. `hippo status` must show the two numbers that you wrote down.

   ```bash
   tar -xzf ../project-memory.tgz
   hippo status
   ```

5. Is the full path of the project the same as on the old computer? Then also copy
   Claude Code's own notes for it, the folder `~/.claude/projects/<project>/memory/`.
   Hippo holds a copy of each note, and sets a copy aside when its note is gone. At
   another path, leave that folder out, or hippo saves each note twice.
6. Connect your agents and install the local search model, about 480 MB:

   ```bash
   hippo init
   ```

   You can skip its hint to run `hippo embed`. The search vectors moved with the
   store.

7. If you made an export in step 3, add those memories now. Each arrives as a new
   memory with its pin and its dates, without most tags, its source or the mark
   that a note was checked.

   ```bash
   hippo import --file ../this-computer.json
   ```

   The import prints each note that stays pinned. `--no-pins` leaves out all
   pins. A note that hippo does not trust comes in with no pin. An export of the
   shared store, `~/.hippo/`, brings the pins of all its projects into the project
   that imports it. In the global store, only a note of no project keeps its pin.
   An imported note has no project name, so in the global store each project can
   see it. Import a project's notes in the folder of that project.
   A note of what the agent said by itself gets no markdown file here either.
   An imported pin is not in what `hippo session-rules` sends: only
   `hippo rules build` makes that page. `hippo context --pinned-only` shows your
   pinned rules.

8. Search for something that you know is there, and look at your pinned rules:

   ```bash
   hippo recall "how do we deploy"
   hippo context --pinned-only
   ```

When both are right, delete `project-memory.tgz` on both computers. Keep the old
`.hippo/` and `hippo-before-move` as a backup until you are sure.

## If something looks wrong

- **Your pinned rules do not show.** The project has another name on this
  computer, so hippo treats its memories as another project's. The name is the
  `id` in `.hippo-project.json`, else the `origin` remote, such as
  `github.com/acme/api`, else the folder name. Give the project the same `origin`
  remote as before. With no remote, give the folder its old name, or pack it again after a
  hippo version later than 3.40.1 opened it: `.hippo/` then carries the folder's old names.
- **Only a rule that all your projects share is missing.** It is in `~/.hippo/` on
  the old computer.
- **You want to keep the new name.** `hippo projects` lists the names in the
  store. Move the memories to the new name. The first command only shows what
  would change. The second one makes a backup and does it:

  ```bash
  hippo projects merge <old-name> <new-name>
  hippo projects merge <old-name> <new-name> --apply
  ```

- **Searches give other results.** Run `hippo doctor`. If it says
  `embeddings not installed`, run `hippo init`. If your embeddings come from an
  API, set its key on this computer. Memories in this computer's own `~/.hippo/`
  can also show in the results.

## What to copy, and what not

- Copy the whole folder, never `hippo.db` alone. The newest memories can still be
  in `hippo.db-wal`, next to it.
- `hippo export` is for reading your memories or for another tool. `hippo import`
  saves its file as new memories with their pins and dates, without most tags,
  their project, their source or the mark that a note was checked.
- A git clone is not a move. It leaves out `hippo.db`, even if you commit `.hippo/`.
  The markdown files that are left gave us 1,195 of the 1,223 memories. That was
  before hippo stopped writing files for
  [what the agent says by itself](../README.md#what-the-agent-replies), so a clone
  now has fewer.
- Memories that all your projects share are in `~/.hippo/`, a separate store. These
  steps do not move it.
- The two computers do not sync after the move. Work on one of them.
