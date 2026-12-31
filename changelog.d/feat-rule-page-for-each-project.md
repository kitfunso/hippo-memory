### Changed

- **hippo keeps one rule page for each project.** A line now shows only in the project where you typed its rule, and in the worktrees of that project. Before, a chat at home got the rules of each project. A rule typed at home, or in a folder with no project, shows only on the page of those folders. `hippo rules` shows the page of your project, and `hippo rules --all` shows the others.
- **After the update you can see fewer lines.** Your old page comes apart by project. A line that came from two projects waits for your next `hippo rules build`. A rule that you typed for all projects shows only where you typed it.
- **Most old pages need one new build.** If your old page showed a line in every project, each new chat says `hippo: rules now show only in the project where you said them. Build your pages again: hippo rules build` until you do so. A rule that you typed at home, or in two projects, shows nowhere before that build, which reads your last 30 days again.
- **`hippo forget --person` before that build keeps the name out of it.** The build then reads no old message again, so type each rule of your home folder once more.
- **A line that you took off before the update stays off the page.** hippo sends its words to no model call, so the same rule in other words can come back. `hippo rules drop <n>` takes it off again.
- **A line number stays only while the words of its line stay.**
- **A deleted folder is now named by two parts of its path,** such as `old/api (deleted folder)`, and never by your account name. A page that you already have keeps its name, and `hippo rules build --deleted-folders` can read its folder again.
- **A chat with no project no longer gets the saved typed rules of your projects at each prompt.**
- **An older hippo cannot read the new page file.** It says `Cannot read <file>`, and it does not write over the file. `hippo rules forget` in the older hippo deletes it.

### Known limitations

- When the remote address of a project changes, its page stays under the old name. `hippo rules --all` shows it, and `hippo projects merge` moves the notes only.
- When a chat changes its folder, each message goes to the page of the folder it was typed in.

No ledger row: these faults came with the pages for each project, which no release holds yet.
