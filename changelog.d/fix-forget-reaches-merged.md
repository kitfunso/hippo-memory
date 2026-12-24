### Changed

- **For store authors:** a person's or a connector's removal of a memory must also undo each sleep merge that holds its text (`undoMerges`) and delete each fact with `extractedFrom` that memory, live or dormant, in the same transaction. `isFactEdit` finds the row a person's edit of a fact wrote. A store can add `EntryWrites.remove`, which answers the rows that went alongside, and `removedRows` on a reject, so that the reply can name them. The store-kit conformance suite checks the merge, the facts and `remove`.
- **`hippo forget` and `hippo reject` name what else they removed.** Each merged memory, fact and shared copy gets a line with its id, and a line says when a person had edited or pinned it. The API and `hippo serve` answer the same list as `alsoRemoved`.

### Fixed

- **A forgotten memory no longer lives on inside a merged one.** `hippo sleep` merges near-duplicate memories into one new memory. When you forget, reject or archive one of the originals, or someone deletes it in Slack or GitHub or edits it in Slack, the merged memory now goes at once, from recall, the search index and its markdown file. The other originals come back into recall with at least the half-life of the merged memory, and the next sleep can merge them again.
- **A forgotten memory takes the facts read out of it.** `hippo sleep` and `hippo remember --extract` can store short facts from a memory. They now go with it, faded ones and ones you edited or pinned too, and so do the topic summaries that quote them.
- **`hippo forget` and `hippo reject` remove the copy you shared.** A copy that `hippo share` or `hippo promote` put in your own global store goes in the same command, with what the global sleep merged from it. hippo removes a global row only when its text and creation time match the memory. A copy that another project already synced down stays there: forget it in that project.
- **Two `hippo forget` commands at once no longer warn about a markdown file.** One command could also write the file of a memory that the other had just forgotten. It now takes that file back.
- **The replies of `reject` and `unreject` say what does not come back.** `unreject` lets the text be saved again. It does not bring back a removed memory, its pin or its tags. A refused write now says who can allow the text again.
