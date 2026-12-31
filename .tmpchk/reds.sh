bad=0
red() { sed -i "$3" "$2"; if git diff --quiet -- src; then echo "NO CHANGE: $1"; bad=1; return; fi
 if ! npm run build > /tmp/b 2>&1; then echo "BUILD FAILS: $1"; tail -3 /tmp/b; bad=1; git checkout -q -- src; return; fi
 npx vitest run $4 -t "$5" > /tmp/o 2>&1; if [ $? = 0 ]; then echo "NOT RED: $1"; bad=1; else echo "red: $1: $(grep -E 'Tests  ' /tmp/o | tr -s ' ')"; fi; git checkout -q -- src; }
red switch-gate   src/api/sleep/sleep-run.ts      's/if (ctx.config.smallModel.sortPairs) {/if (true) {/'            tests/api/sleep-sorts-note-pairs.process.test.ts "asks nothing: no smallModel block"
red mask          src/api/sleep/sort-pairs.ts     's/redactSecretsStrict(note.content)/note.content/'                 tests/api/sleep-sorts-note-pairs.process.test.ts "masks each note alone, puts"
red mask-egress   src/api/sleep/sort-pairs.ts     's/redactSecretsStrict(note.content)/note.content/'                 tests/core/llm-egress-redaction.test.ts "pair sorting question masks"
red one-line      src/api/sleep/sort-pairs.ts     "s/\.replace(LINE_BREAKS, ' ')//"                                   tests/api/sleep-sorts-note-pairs.process.test.ts "masks each note alone, puts"
red dollar        src/api/sleep/sort-pairs.ts     's/() => cases)/cases)/'                                            tests/api/sleep-sorts-note-pairs.process.test.ts "masks each note alone, puts"
red same-home     src/api/sleep/new-note-finds.ts 's/sameHome(find, note) \&\& //'                                    tests/api/sleep-sorts-note-pairs.process.test.ts "never puts notes of two scopes"
red length        src/api/sleep/new-note-finds.ts 's/note.content.length <= MAX_NOTE_CHARS \&\&/true \&\&/'           tests/api/sleep-sorts-note-pairs.process.test.ts "leaves typed messages"
red machine       src/api/sleep/new-note-finds.ts 's/!MACHINE_SOURCES.has(note.source) \&\&/true \&\&/'               tests/api/sleep-sorts-note-pairs.process.test.ts "leaves typed messages"
red instruction   src/api/sleep/new-note-finds.ts 's/!detectInstruction(note.content).flagged/true/'                  tests/api/sleep-sorts-note-pairs.process.test.ts "leaves typed messages"
red import-as-new src/api/sleep/new-note-finds.ts "s/!note.source.startsWith('import:') \&\& //"                      tests/api/sleep-sorts-note-pairs.process.test.ts "leaves typed messages"
red backlog       src/api/sleep/new-note-finds.ts 's/BACKLOG_NOTES = 60/BACKLOG_NOTES = 200/'                         tests/api/sleep-sorts-note-pairs.process.test.ts "newest 60 of more than 200"
red note-one      src/api/sleep/sort-pairs.ts     's/= swap ? /= false \&\& swap ? /'                                 tests/api/sleep-sorts-note-pairs.process.test.ts "the later save held first"
red three-finds   src/api/sleep/sort-pairs.ts     's/FINDS_PER_NOTE = 3/FINDS_PER_NOTE = 20/'                         tests/api/sleep-sorts-note-pairs.process.test.ts "by the count of pairs"
red question-cap  src/api/sleep/sort-pairs.ts     's/if (questions.length === MAX_QUESTIONS) break;//'                tests/api/sleep-sorts-note-pairs.process.test.ts "three questions at most"
red pair-cap      src/api/sleep/sort-pairs.ts     's/more.length <= MAX_PAIRS/more.length <= Infinity/'               tests/api/sleep-sorts-note-pairs.process.test.ts "by the count of pairs"
red char-cap      src/api/sleep/sort-pairs.ts     's/<= MAX_QUESTION_CHARS;/<= Infinity;/'                            tests/api/sleep-sorts-note-pairs.process.test.ts "by the count of characters"
red asked-once    src/api/sleep/sort-pairs.ts     's/\.filter((p) => !asked.has(pairKey(p)))//'                       tests/api/sleep-sorts-note-pairs.process.test.ts "asks no labelled pair twice"
red failed-waits  src/api/sleep/sort-pairs.ts     "s/question.outcome === 'answered';/question.outcome !== 'waiting';/" tests/api/sleep-sorts-note-pairs.process.test.ts "asks the same notes again"
red give-up       src/api/sleep/sort-pairs.ts     's/failures < GIVE_UP_AFTER/failures > 0/'                          tests/api/sleep-sorts-note-pairs.process.test.ts "gives them up after the third sleep"
red time-out      src/api/sleep/sort-pairs.ts     's/else if (reply.stop) break;//'                                   tests/api/sleep-sorts-note-pairs.process.test.ts "asks no more in that sleep"
exit $bad
