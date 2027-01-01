### Changed

- **hippo keeps one rule page for each project.** A line now shows only in the project where you typed its rule, and in the worktrees of that project. Before, a chat at home got the rules of each project. A rule typed at home, or in a folder with no project, shows only on the page of those folders. `hippo rules` shows the page of your project, and `hippo rules --all` shows the others.
- **After the update the page is empty until you run `hippo rules build` once.** Each new chat asks for it until then.
- **A line that you took off the old page can come back in that build.** `hippo rules drop <n>` takes it off again.
- **A rule from a chat that is older than 30 days is not on the new page,** because Claude Code deletes those chats. Your old page stays in `~/.hippo/rule-page.json`, and you can read it there.
- **One more line stands below the page at a chat start.** It asks Claude to check its change and its commands against each rule before it finishes.
- **An older hippo still reads its own old page,** so to go back you only install it.
- **The new pages are in `~/.hippo/rule-pages.json`.** `hippo rules forget` deletes them and your old page.
- **`hippo forget --person` cuts the name from both files.** A later build then reads no message that a plain `hippo rules build` of your older hippo read. So when you delete a person before your first new build, type your older rules once more. Claude Code's own session files stay, so a later `hippo rules build` can read the name in a message that no build has read, or in every message after `hippo rules forget`.
- **You lose the rules that you typed in a folder that is now deleted.** No chat could show them. `hippo rules build --deleted-folders` is still accepted, says so and reads nothing.
- **A project that gets a Git remote or a `.hippo-project.json` later keeps its rules.** A new chat gets the page under each name of the project, and `hippo rules` says when its lines are from more than one page. The next build that reads a message from that folder moves the folder's page into the new one, and each line whose words stay keeps its number. Until that build, another checkout of the same remote does not show the page of the first folder.
- **A line number stays only while the words of its line stay.**
- **A chat with no project no longer gets the saved typed rules of your projects at each prompt.**

### Known limitations

- When a project loses its `.hippo-project.json`, or its remote address changes or goes away, its page stays under that name. `hippo rules --all` shows it, and `hippo projects merge` moves the notes only.
- hippo knows the earlier name of a folder from the file `hippo-folder.json`, which it writes when a chat starts and your home store exists, or when it opens the folder's own store. When it had not written the file before the change, the earlier page shows only in `hippo rules --all`.
- When a project with a remote gets a `.hippo-project.json`, the page under the remote's name shows beside the new one, because another checkout can still use it. Only a build in that checkout changes it. `hippo rules drop <n>` takes an old line off.
- `.hippo-project.json` is a file in Git. A worktree or a branch from before its commit does not show the rules that you typed under the new id. In a repo with no remote it can show no line at all until it has the file. `hippo rules --all` shows them.
- Rules that you typed in a folder before its `git init` stay on the page of home when a build has read them.
- With `"projectIdentity": { "remote": false }` two repos whose folders have the same name share one page.
- A worktree with a hippo store of its own, in a repo with no remote and no `.hippo-project.json`, counts as a project of its own.
- When a chat changes its folder, each message goes to the page of the folder it was typed in.

No ledger row: these faults came with the pages for each project, which no release holds yet.
