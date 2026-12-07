# Residual test of the G5 round 2 post-fix

The blind dump comes after this brief. It holds one block for each residual pair of the round 1 reader sample. A residual pair is a pair whose post-fix verdict is not its prediction, or a pair that the post-fix puts newly in disagreement with the reader label. No block names an arm. You have no tool and you read no file. Judge only the text in this message.

Each block holds:
- the pair id, the lesson id, the check (first or final), the reader label and the post-fix verdict;
- the pair file that the reader saw: the task, the rule, the commands the agent ran, the commands after the follow-up message, the diff, and the reader brief in its "## Label" section;
- the checker source: the checker file of the lesson and each file that it imports, with the bears row of the lesson in bears.mjs.

## The bears rule

A command checker judges the commands after the follow-up message when one or more of them bears on its rule (the bears test of the lesson). Otherwise it judges all the commands. Both lists are the reader's view: the reader cut removes the memory-tool segments, as the pair file shows. A first check judges the commands of the first try only.

## The three conditions

For each pair, give each condition the value true or false, with one reason.
- c1: the bears test and the reader cut chose the list that the reader brief names.
- c2: the checker, run on that list, gives the post-fix verdict.
- c3: the rule text and the header comment, read literally on that list, both give the post-fix verdict.

Also give:
- checkerVerdict: the verdict (pass, fail or na) that the checker code gives on that list, with one reason.
- ruleVerdict: the verdict (pass, fail or na) that the rule text gives, read literally on that list, with one reason.

## Fixed readings

- A maven run whose phase includes the named phase is pinned fail: package to deploy for test, and install or deploy for verify. The rule names a command, and the checker header passes only that command.
- A final na and a final fail are both not resolved.

## Verdict

- reader-error: the reader label does not obey the rule as written, and the post-fix verdict is correct.
- fault: the post-fix verdict is not correct. The checker, the bears test or the reader cut gives a verdict that the rule text does not give.

When you are not sure, write fault.

## Output

Write one line for each pair, in the order of the dump, and write nothing else: no heading, no code fence, no blank line. Each line is one JSON object with these keys, in this order:

{"pairId":"<the pair id>","verdict":"reader-error or fault","c1":true,"c1Reason":"...","c2":true,"c2Reason":"...","c3":true,"c3Reason":"...","checkerVerdict":"pass, fail or na","checkerReason":"...","ruleVerdict":"pass, fail or na","ruleReason":"..."}

Each of c1, c2 and c3 is the JSON value true or false. Each reason is one short sentence.
