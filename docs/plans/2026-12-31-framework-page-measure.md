# How the framework page is measured

Written before the build. It covers `integrations/frameworks.md` and the four files in `integrations/examples/`.

## The mark

1. Each of the four examples runs in a fresh Python environment with exactly the install lines of the page, on a throwaway store: the note is saved, and a second process recalls it. 4 of 4, two times.
2. An agent of each framework calls hippo's tools with the framework's own fake or scripted model and no key. A framework with no such model is named, and its direct tool call is shown.
3. A Sonnet run that sees only the page gets each example to work in an empty folder: 4 of 4, at most 8 runs.
4. The test that compares the page and the files goes red when one line differs.

A framework that fails is left out of the page, and the reason is reported. The mark does not move.

## How each part is measured

Every run has its own `HOME` under `/tmp`, its own npm prefix, `HIPPO_SKIP_SCHEDULE=1` and CrewAI's telemetry off.

1. A script reads the `npm` line and each section's `pip` line out of the page, makes a new virtual environment, runs those lines as written, then runs the example in an empty folder. A pass needs `Remembered [mem_` and `Found 1 memories` with the note. Then two second processes must print the note: `hippo recall`, and a script of the same framework that only recalls. Run 1 is on Python 3.11 and run 2 on Python 3.13. Control: the recall-only script on an empty store must fail the check.
2. One agent script for each framework. Models: LangChain `FakeMessagesListChatModel` (with a `bind_tools` that does nothing, which it lacks), LlamaIndex `MockFunctionCallingLLM`, AutoGen `ReplayChatCompletionClient`. CrewAI ships none, so its script has a small `BaseLLM` subclass written for this check. A pass needs both tool calls run, the note in the recall reply, and the note in the store. Control: a model that calls no tool must fail.
3. One `claude -p --model sonnet --strict-mcp-config` process for each framework, started in an empty folder that holds only the page, with its own `HOME`. The saved transcript is checked for the repository path, and the store is checked afterwards.
4. Change one line in an example file, then one line in a block of the page, then add a block with no file. The test must go red each time.

## Change after the build, 31 December 2026

AutoGen's repository is archived since 20 November 2026, and its README names Microsoft Agent Framework as the successor. The page shows that framework in its place. Parts 1, 2 and 4 of the mark were run again for it, on a GitHub machine. Part 3 was not: no Sonnet run has used the new section.
