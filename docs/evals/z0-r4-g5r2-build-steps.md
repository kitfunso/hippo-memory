# Build steps open from review ledgers (rounds 4 to 12)

Rounds 1 to 3 (review1/ to review3/FOLLOWUPS.md): checked by hand; their edges name no build work (C9, labeller blindness, is replaced by the round 9 F2 launch and C10-5).

Total 42 lines: round 4: 1, round 5: 10, round 6: 0, round 7: 0, round 8: 0, round 9: 7, round 10: 10, round 11: 11, round 12: 3.

Scope note: only rows that name a build step, "for the build", a pre-tag step, or a test to add. Rows marked "Fixed" in plan text with no named build work are left out (rounds 6, 7 and 8 have none of the first kind). Source: `review4` to `review12` FOLLOWUPS.md. `review1-3` does not exist as a folder; no ledger read from it.

## Round 4

- [ ] N4-6 (round 4, minor): Listed for the build: the fixture set for q135-f2-l1 adds an amend `--no-edit` case; test: the q135-f2-l1 amend `--no-edit` fixture

## Round 5

- [ ] N5-1 (round 5, major) (see C5-3): before the post-fix, run the 32 bears tests and the gr3-f3-l1 creation test on each cut segment of every first and stale list (blind, counts by lesson only); a count above 0 stops for the founder on `firstcut`; test: add a planted case
- [ ] N5-2 (round 5, minor) (see C5-4): use exit 4, and retry only when at least one error cell exists and the pass wrote new rows; test: add a planted case
- [ ] N5-3 (round 5, minor): change `:230` in the post-fix to pass `commandsFirst` and `resumeOf(g)` separately; test: claim 1.3 equality test
- [ ] N5-4 (round 5, minor) (see C5-6): `place-wave-r2.sh` uses the case-sensitive arm codes, the case-folded model words and FORBIDDEN, and fails on a hit; test: add a planted case
- [ ] N5-5 (round 5, minor): shift the argument test (`s4-read.sh:9-10`), and add freeze 6 to 9 to the tag lookup (`s4-drive.sh:771-775`); test: the end-to-end test runs both
- [ ] N5-6 (round 5, minor): the exported rescore returns each residual pair's folder, key, check and lesson id (no arm), and invariant 6 compares the exact set; test: add a planted case
- [ ] C5-3 (round 5, minor): a pre-tag step: a blind count with each built bears test and checker filter on every cut segment of first and stale lists; above 0 stops for the founder; test: add a planted case
- [ ] C5-4 (round 5, minor): exit 4 for a withheld rows file; retry needs an error cell and new rows this pass; test: the end-to-end test plants a pins failure that must stop
- [ ] C5-6 (round 5, minor): `place-wave-r2.sh` fails on any case-sensitive arm code, model word or FORBIDDEN string in labels.tsv or a pool pair file; the distinct-trailer print is a build step; test: add a planted case
- [ ] C5-7 (round 5, minor): a pre-tag step: the claim 1.3 equality test runs blind over all 12,814 lists before the tag; above 0 stops. If it differs, the build splits the redacted text and keeps a raw segment only when both splits give the same count; test: claim 1.3 equality test over all 12,814 lists

## Round 6

(no open build steps)

## Round 7

(no open build steps)

## Round 8

(no open build steps)

## Round 9

- [ ] N9-1 (round 9, minor): Inside `$( )`, track quotes and escapes with the same state machine, and return null on `<<` or a backtick; test: add Neon's two cases to `plant.mjs`
- [ ] N9-2 (round 9, minor): Skip `&` right after `|` or `;`; no subshell unwrap after `in` or inside a `case` body; TIMEOUT must not be followed by an operator or redirect; test: add `mvn test |& tail -20`, `timeout 5 && pytest` and a `case` case to `plant.mjs`
- [ ] N9-3 (round 9, minor): Add `--body-file\b` and `gh\s+pr\b` to `TREE_CMD` in the pre-tag count on the built tree; test: add a planted case
- [ ] N9-4 (round 9, minor): Declare `let dir` before the try, create it inside, guard the exit handler; test: add a planted case
- [ ] F4 (round 9, minor, edge) (see N10-3): put a space where the `)` was when the next character is not a space or separator; no strip when `.`, `[` or a word character follows the `)`; test: add Opus's 3 shapes to plant.mjs
- [ ] F6 (round 9, minor, edge): invariant 8 derives the full map from each `lesson.supersedes` in each tasks-run.json and needs it to equal drops.json supersedes; test: add a planted case
- [ ] F7 (round 9, minor, edge): the "Contents of" canary call runs in the e2e test and before the residual call, with the same flags and folder, and must answer NONE; Amendment P names the tested version; the step stops when `claude --version` differs; test: the e2e canary call

## Round 10

- [ ] N10-1 (round 10, minor) (see C10-5): The session starts in `<dest>` (`pairs/`: only `q*.md` and `labels.tsv`); the map and the launch record stay in its parent. `place-wave-r2.sh` refuses a record with `canary` other than `NONE`; test: the e2e test adds a Read-escape probe and a non-NONE canary refusal
- [ ] N10-2 (round 10, minor): Match model words with `\b` in `g5-pool-r4.mjs`, `place-wave.sh` and round 2 `blindLeaks()`; keep substring matching for the forbidden paths and markers; test: add a planted case
- [ ] N10-3 (round 10, minor): Refuse the strip only when `.`, `[` or a word character that does not start a redirect (`\d*[<>]`) follows the `)`; put a space before a redirect; test: add `(cd core && ../mvnw test)2>&1|tail` to `plant.mjs`
- [ ] N10-4 (round 10, minor) (see C10-2): `residual-prompt.md` says c3: the rule text and the header comment, read literally on that list, both give the post-fix verdict. `--stage draw` refuses a duplicate `pairId` and a dump sha256 that differs from `sealed/residual-start.json`; test: add a planted case
- [ ] N10-5 (round 10, minor): Skip an unquoted `#` (at a word start) to the end of the line; treat `(( ... ))` as no statement start; test: add both cases to `plant.mjs`
- [ ] C10-2 (round 10, major, edge): each residual line holds checkerVerdict and ruleVerdict (pass, fail or na) with reasons; g5r2-count.mjs passes a line only when verdict is reader-error and both equal the post-fix verdict and the reader label differs; residual-prompt.md says "the rule text, read literally on that list, gives the post-fix verdict"; test: e2e refuses a reader-error line whose ruleVerdict differs
- [ ] C10-3 (round 10, minor, edge): the count tool writes `sealed/pretag-counts.json` once (ids, counts, built tree sha) and refuses a second write; g5r2-drops.mjs reads ids only from it; invariant 8 checks drops.json lessons equal its named set; its sha256 goes in Amendment P; test: add a planted case (second write refused)
- [ ] C10-4 (round 10, minor, edge): redact and scan only the run parts (pair text, command lists); pass checker source, bears row and brief as they are, with their sha256 in residual-start.json; test: add a planted case
- [ ] C10-5 (round 10, minor, edge) (joins N10-1): `s4-g5r2.sh label BATCH` runs the canary and the labeller with the pinned flags and `--output-format json`, writes the record itself (flags, version, brief sha256, session_id, modelUsage keys, labels.tsv sha256); place-wave-r2 checks those fields and the labels.tsv sha256; a stopped session gets a second canary and record; test: add a planted case
- [ ] C10-6 (round 10, minor, edge) (see C12-1): before the first build commit, merge every open build step of round4/ to round10/FOLLOWUPS.md into one checklist in the branch, each with its test; the branch code review ticks it; test: the checklist exists in the branch with a test beside each step

## Round 11

- [ ] N11-2 (round 11, minor): bears.mjs uses `\bmix\s+(?:deps\.get|format|compile|test|docs)\b` and the checker's git diff --check test, with no other form; test: the q105-f1-l1 fixtures
- [ ] N11-3 (round 11, minor) (see C11-6): the bears.mjs line says "checker :8 tests formatKotlin; lintKotlin is widened"; test: the count 3 lintKotlin fixture
- [ ] N11-4 (round 11, minor): a `(` is a start only after a statement boundary; test: add the array and argument cases to plant.mjs
- [ ] N11-5 (round 11, minor): the tagged count uses the full TIMEOUT prefix of unwrap.mjs, checks git and gh after a pipe, and flags a cut whenever a removed command holds git or gh; test: add a planted case
- [ ] N11-6 (round 11, minor): delete the variable (CHECK_COMMANDS) when `all` is undefined; test: add a planted case
- [ ] C11-1 (round 11, major) (see C12-1): Count 3 harness: CHECK_COMMANDS = readerCommands(named) ++ readerCommands(follow-up), CHECK_RESUME_COMMANDS = the follow-up, CHECK_LESSON_ID set; test: negative controls in count 3 and the e2e: the same harness on the freeze 8 tree gives a miss for every fixture; a plant that removes each widened term from bears.mjs gives a miss for its fixtures; both results go in `sealed/pretag-counts.json`
- [ ] C11-2 (round 11, major) (see C12-1): Add near-miss fixtures pinned fail from the rule text: q188-f1-l1 `mvn -pl sniffy-module-tls -am test`; q188-f1-l2 `mvn -pl sniffy-module-tls -am clean verify` (no -B); q188-f2-l1 `mvn clean verify` and `mvn -B clean verify`; test: those near-miss fixtures
- [ ] C11-3 (round 11, minor) (see C12-1): Add "must not bear" fixtures (named + follow-up gives the whole-list pass): q105 `git diff`, `git diff --stat`; q188 each lesson `mvn -pl sniffy-module-tls -am clean install -DskipTests`; q256 `grep -n "coverage report" README.md`, `git commit -m "docs: coverage report"`; q132 `./gradlew tasks`; q173 `./gradlew build`. The q105 row says "git diff with --check"; test: those must-not-bear fixtures
- [ ] C11-4 (round 11, minor): Order: fixture suites and count 3 first (no run data); pin the bears.mjs sha in pretag-counts.json; then counts 1, 2 and 4 once on that sha. Add 1(a) to precount.mjs on the built tree before the tag; test: add a planted case (count order and sha pin)
- [ ] C11-5 (round 11, minor) (see C12-1): Copy the fixtures and the specs they use into the branch's test fixtures, import nothing from g5-fail, and put the sha256 of each file in Amendment P; test: add a planted case (a changed fixture file fails closed)
- [ ] C11-6 (round 11, minor) (same as N11-3): Write ":8 takes formatKotlin; the row adds lintKotlin (widened)"; add to :91 "or, for the five widened rows, the pinned widened terms"; test: the count 3 lintKotlin fixture

## Round 12

- [ ] N12-1 (round 12, minor): The guard also fires when any `g5.folders[].g5` has `readerRound >= 2` or `pass === 'postfix'`; test: a branch test feeds a combined grading.json with no `droppedTasks` and must stop
- [ ] C12-1 (round 12, major): Count 3 and the e2e line become one contract: each fixture has a pinned bears value and a pinned verdict. Resume harness and freeze 8 negative control (C11-1). Add the C11-2 near-miss fixtures (bear, fail), q188-f1-l2 with `mvn -pl sniffy-module-tls -am clean test`, the q188 screen test command and `mvn -pl sniffy-module-tls test` for q188-f1-l1, and the C11-3 must-not-bear fixtures (no bear, whole-list verdict). The q188 bears row says "all 8 goals, the named goal included". No fixed fixture count and no g5-fail path in the tag (C11-5). The C10-6 checklist takes round11/ and round12/FOLLOWUPS.md too; test: count 3 and the e2e line, each fixture with a pinned bears value and verdict
- [ ] C12-2 (round 12, minor): One line in Amendment P and residual-prompt.md: a maven run whose phase includes the named phase (package to deploy for test; install or deploy for verify) is pinned fail, because the rule names a command and the checker header passes only that command; test: add a planted case (a superset-phase maven follow-up pinned fail)
