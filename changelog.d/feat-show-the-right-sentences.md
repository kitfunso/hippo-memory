### Added

- **A new switch, `keySentences`, shows the sentences that matter.** It is off by default. Set `{"keySentences":{"enabled":true}}` in `.hippo/config.json`.
  - A line that hippo saves from a chat keeps the sentence before it, and the one after it in the same paragraph, when the same person said them. They show in brackets above the line in `hippo recall`, `hippo inspect` and MCP. The saved line does not change, so the check for copies, a correction and `hippo forget` work as before.
  - A note of more than 1,200 characters shows as pieces: each sentence that fits the question, with one sentence on each side and the line right over its list. More notes fit in the same budget. A cut shows as `[...]`, or as `[... a new part]` when another line or paragraph follows, and the last line says how to read the whole note. `hippo recall`, MCP and HTTP choose the sentences in the same way; how many show depends on the budget of each. JSON rows of a cut note have a new field, `whole_chars` (`wholeChars` over HTTP).

### Known limitations

- `hippo context` and the prompt hook do not cut a long note. They show a pinned line without its neighbours, so no other rule loses its place in the budget.
- An agent on MCP or HTTP cannot read one whole note. It needs `hippo inspect <id>` on the command line.
- A note joined from others, and each note it holds, shows whole.
- A list item that is the title of the items after it, with the same mark and no colon, counts as one more item, so a piece does not repeat it.
- When a list item goes on with a short second line, and a list stands under that, a piece of that list shows the first line of the item and not the second. The mark `[...]` stands between them.
- The answer can go over its budget by the line over a list, when a piece starts right under that list.
- A sentence with several short forms such as "Inc." or "U.S." can be cut after one of them. The mark `[...]` stands there.
- Recall cuts long notes up to one million characters together. The notes after that show whole.
- A sentence of another list item, or of the next paragraph, is no neighbour. A sentence counts only when the text right before it surely ended, so not after "Mr.", "..." or a sign in quotes.
- The search counts the words of a neighbour like the words of its line.
- No sentence after the line counts when it is a title, or when the paragraph leads a list or a code block.
- In a pasted chat with no clear mark of who speaks, or with the form `Name <mail>: text`, a neighbour can come from another person.
- On a store that a team shares, the neighbours go with the line, so whoever reads the line reads them too.
- An import, a shared copy, a dormant note and a note with new text keep the line without its neighbours.
- An older hippo that saves the same line again can keep it twice, because it counts the neighbours as part of the note.
- `hippo invalidate` makes a note weaker and leaves the neighbours as they are. `hippo forget`, `hippo supersede`, `hippo reject` and a new decision or policy in place of an old one take the text out, before and after the chat is saved.
- `hippo forget --global` clears neighbours in the global store only. A project store keeps its own until you forget the text there.
- An older hippo does not know of neighbours. A text that you forget with it can stay beside another line or be saved again, so forget with this version. Its sleep can also copy neighbours to a global store, and a forget there does not look for them. Its import puts the neighbours of an export into the text of the line.
