# Said twice in the same words: one stronger note with the first date

This is its own idea with its own mark. It does not claim anything about repeats in other words.

## The idea
A person corrects the agent a second time with the same words. Today sleep keeps one note and drops
the other with no gain. Hippo should keep one stronger note that holds the first date.

## What "the same words" means
The two texts are equal apart from spaces, line breaks and how an accent is encoded. This is the
meaning hippo has today (`duplicateKey` in `src/base/util/same-text.ts`). Nothing looser counts.
A change of case, of one mark such as a full stop, or of one word makes another text.

## The mark (written before any case, script or test)
| Set | Size | Pass |
|---|---|---|
| Repeats: the same words, said two or three times on different days | 24 | 24 of 24 |
| Look-alikes: a different number, name, path, flag, case, or "never" against "always" (4 each) | 24 | 24 of 24 |

A repeat passes only if, after one sleep, all of this is true:
1. One note stays.
2. The day hippo prints for it is the day of the first saying.
3. It is stronger than the same note said once: one more retrieval and 2 more days of half-life for
   each repeat. Its strength is not lower than that of the newest saying.

A look-alike passes only if both notes stay and neither gets a first date, a retrieval or half-life.

One miss in either set fails the mark. The cases are made-up text. A writer who has not seen the code
or the rule writes them, and they go into `tests/fixtures/said-twice-cases.json` before the rule.
Do not change a case to make it pass.

## The path the mark covers
`hippo remember` (with or without `--error`) more than once, then `hippo sleep`, default config.
Capture paths are not covered: they read one transcript more than once, so a held text there is not
proof of a second saying.

## Order
1. This file. 2. The cases. 3. The cheap test: a script over the cases, with today's compare step and
a small change to what the note that stays takes over. 4. Build only if the cheap test meets the mark.
