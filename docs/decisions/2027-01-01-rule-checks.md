# hippo checks a turn against the rule page with data, not code

Date: 2027-01-01
Status: accepted
Links: `src/base/guards/check-form.ts`; `src/domain/rule-page/checks.ts`; `docs/guards.md`

## Context

Code guards (`2026-12-24-lesson-guards.md`) let an agent write a function for a correction. In our count they gave many false alarms, and a small fixed form found the same true ones.

## Constraints and evidence

- A question on good work costs the user more than a missed mistake.
- In the first unseen test 9 of 25 checks caught neither bad turn. 14 of their 18 misses were another spelling of the mistake, so the model now writes three different breaks before each check.
- Nothing a model wrote may run as code, and no turn may end late.
- A fixture holds 21 written checks, 99 good turns and 60 bad turns that we made up. The checks ask on no good turn and catch the break of 19 of the rules (`tests/guards/check-form.test.ts`).

## Decision

The model call that builds the rule page also writes, for each line that plain text can show, a check in a fixed form. hippo parses it strictly, proves it on its own example turns, keeps it on the line and runs it itself under a time limit. Checks are on by themselves; code guards stay behind `hippo guard on`. A check can look at what the user typed in the turn and stay silent. When it asks about a thing that the user ordered, the agent can answer "Ordered": the work stays and so does the check. In 30 test turns the check stayed on in all and the work in 25. The identity of a check is the newest note behind its line, so one "Not broken" outlives a rebuild and stating the rule again starts a new check.

## Alternatives considered

- Code guards for rule lines too. More reach, but more false alarms and code to sandbox.
- A model judges each turn. It can read intent, but costs a call on every turn.
- Code that finds the user's order by its words. On 279 good turns of three test sets it silenced no question. The agent has the chat and reads the order itself.
- A list of checks beside the page. A second list can drift from the lines; on the line, a dropped line takes its check with it.

## Consequences

- A rule that needs judgement gets no check.
- The runner takes a plain list of checks, so a second source can be added later. None is built.
