### Changed

- **hippo keeps one rule page for each project.** A line now shows only in the project where you typed its rule, and in the worktrees of that project. Before, a chat at home got the rules of each project. A rule typed at home, or in a folder with no project, shows only on the page of those folders. `hippo rules` shows the page of your project, and `hippo rules --all` shows the others.
- **After the update the page is empty until you run `hippo rules build` once.** Each new chat asks for it until then.
- **A line that you took off the old page can come back in that build.** `hippo rules drop <n>` takes it off again.
- **A rule from a chat that is older than 30 days is not on the new page,** because Claude Code deletes those chats. Your old page stays in `~/.hippo/rule-page.json`, and you can read it there.
- **An older hippo still reads its own old page,** so to go back you only install it.
- **The new pages are in `~/.hippo/rule-pages.json`.** `hippo rules forget` deletes them and your old page.
- **`hippo forget --person` cuts the name from both files.** A later build then reads no message that a plain `hippo rules build` of your older hippo read. So when you delete a person before your first new build, type your older rules once more. Claude Code's own session files stay, so a later `hippo rules build` can read the name in a message that no build has read, or in every message after `hippo rules forget`.
- **You lose the rules that you typed in a folder that is now deleted.** No chat could show them. `hippo rules build --deleted-folders` is still accepted, says so and reads nothing.
- **A project that gets a Git remote or a `.hippo-project.json` later keeps its page.** The next build goes on from it, and its lines get new numbers. `hippo rules --all` still shows the page under the earlier name.
- **A line number stays only while the words of its line stay.**
- **A chat with no project no longer gets the saved typed rules of your projects at each prompt.**

### Known limitations

- When the remote address of a project changes, its page stays under the old name. `hippo rules --all` shows it, and `hippo projects merge` moves the notes only.
- A worktree with a hippo store of its own, in a repo with no remote and no `.hippo-project.json`, counts as a project of its own.
- When a chat changes its folder, each message goes to the page of the folder it was typed in.

No ledger row: these faults came with the pages for each project, which no release holds yet.
