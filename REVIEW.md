# Review notes

Reviewers read this before a review. It lists the breaks users already hit, so a review checks the
same places again. Add a line when a patch release fixes a new kind of break.

## When the diff touches `src/surface/capture/`

Capture and stored rules broke in 8 patch fixes across 6 releases between October and December
2026. Check each item that the diff can reach:

- **Text inside markup.** A rule cut from inside a bold span, an aside or a label is junk. Strip
  markup before the quality gate, and make a repair re-run on stores that already ran it (#1134).
- **Whose words.** Only the speaker's own prose is a rule. Pasted blocks, fences, quotes, tables and
  logs are never the person's rule, closed or not (#1158).
- **Rule or note.** A later statement with no rule or preference word stays an unpinned note. "Don't
  worry about it" is not a lasting rule (#1165).
- **Repeats and older copies.** A rule repeated in a reply keeps its `from-user` tag on every capture
  path, full session and `--turn` (#1143). A new rule replaces an older pinned copy that lacks the
  tag, and only in its own project (#1156).
- **Project scope.** A rule replaces a stored preference only in its own project. A capture with no
  project never supersedes a named project's row (#1154).
- **Printed as stored.** Rules print as stored. No regex may depend on one eval's scripted wording
  (#1163).
- **Rules over several sentences.** A labelled correction (`No:`) with its reason in a later sentence
  pins as one rule, and a span with no reason stays a note (#1479).
