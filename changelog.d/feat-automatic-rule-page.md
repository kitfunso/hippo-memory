### Changed

- **hippo keeps one rule page for each project.** A line now shows only in the project where you typed its rule, and in the worktrees of that project. Before, a chat at home got the rules of each project. A rule typed at home, or in a folder with no project, shows only on the page of those folders. `hippo rules` shows the page of your project, and `hippo rules --all` shows the others.
- **After the update you can see fewer lines.** Your old page comes apart by project. A line that came from two projects waits for your next `hippo rules build`. A rule that you typed for all projects shows only where you typed it.
- **A chat with no project no longer gets the saved typed rules of your projects at each prompt.**
- **An older hippo cannot read the new page file.** It says `Cannot read <file>`, and it does not write over the file. `hippo rules forget` in the older hippo deletes it.
