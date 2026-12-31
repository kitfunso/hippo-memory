# Cut a long note when it is read, and keep a captured line's neighbours as context

Date: 2026-12-31
Status: accepted, behind a switch that is off
Links: changelog.d/feat-show-the-right-sentences.md; docs/recall-surface-differences.md (D20)

## Context
A captured line often lost its reason, which stood one sentence away. A long note took the whole budget
of a recall, or did not show at all, so a found fact did not reach the screen.

## Constraints and evidence
- The test counts key sentences on the screen of the real `hippo recall` at 1,500 tokens. It does not
  count right answers.
- Tuning part: the first 100 of 470 LongMemEval-S questions, each chat saved as one note. Cut at reading
  time: 66 of 100. The mark is 60 percent. With 4,000 tokens: 82 of 100.
- 60 real commit messages, saved whole: 60 of 60 at 1,500 and 4,000 tokens. The mark is 48.
- Settings around the chosen ones gave 64 to 69 of 100, so the result does not hang on one number.
- An existing store must open in an older hippo and lose nothing.

## Decision
- Form R: search finds notes as before, then recall cuts the long ones into sentences, scores each by the
  words of the question (BM25 inside its note) and by the place of its note, and fills the budget.
- A piece shows the sentence, one on each side, a mark at each cut and a line that names the whole note.
- A piece of a list, code block or table also shows the line right over it, which can hold the "never".
  It shows no heading or outer list item that stands further up.
- That line holds for an unbroken run of items only. Rules that guessed from the indent whether a text
  between two items belongs to one named the wrong line for some layouts (tabs, quotes, checkboxes).
- The plain mark `[...]` stands only for a cut inside one line, or between items under the line that shows.
  Every other cut, also one inside a code block or table, has the mark `[... a new part]`. Rules that looked
  for a title or a change of speaker in the text that was cut out always missed a layout that people use, and
  chats open and close code blocks in the middle of a line, so text can pass for code.
- One layout stays open: a bullet with no colon that is the title of the bullets after it, with the same
  mark and the same margin. Nothing in the text tells it from the other bullets.
- The neighbours of a captured line go in the `lead_in` column, with an opening of their own.
- The neighbour after a line comes from its own paragraph only, and the one before also from the paragraph
  right over it. Rules that looked further took a title, a rejected list item or the line over the next list
  for one, and that turned the saved line around.

## Alternatives considered
- Form P, pieces with their own index rows and vectors at saving time: needs a table, a migration and a
  second place to delete from. Form R passed the mark, so P was not built and has no number.
- Neighbours in the saved text: breaks the check for copies, correction, reversal and forget.
- A longer limit per note: shows the start of the note and not the sentence asked for.

## Consequences
- Each recall over long notes reads and scores their sentences again.
- A question that shares no word with the sentence finds it only through its note's place or a neighbour.
- A pinned rule goes into each prompt without its neighbours, so it pushes no other rule out. Shared copies
  leave them out too, so a forget has fewer places to clean.

## Reconsider when
- A test with a reader model shows fewer right answers with pieces than with whole notes. That test comes
  before the switch may be on by default.
- Recall over long notes gets slow, or questions in other words miss: then build form P.
