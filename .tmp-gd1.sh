set -o pipefail; export NO_COLOR=1
R=$(ls tests/api/claude-hook-route-orders*.server.test.ts | tr '\n' ' ')
N="tests/capture/reply-save.process.test.ts tests/connectors/slack-one-message.server.test.ts tests/connectors/slack-scope-repair.test.ts tests/db/server-shutdown-bound.process.test.ts tests/store/import-origin-mark.test.ts $R"
s=0
t() { echo "== $1"; for i in 1 2; do npx vitest run $N > /tmp/o.txt 2>&1; c=$?; echo "rc $c"; [ $c = 0 ] || { s=1; grep -E "FAIL|Error:" /tmp/o.txt | head -10; }; grep -E "^ *(Test Files|Tests|Duration)" /tmp/o.txt; done; grep -E "^ ✓ \|" /tmp/o.txt | grep -E "ms" | cut -c1-150; }
if [ "$RUNNER_OS" = Linux ]; then
  for c in "node scripts/checks/check-lint-ratchet.mjs" "npm run -s fmt:check" "npm run -s typecheck:tests" "node scripts/checks/check-long-lines.mjs" "node scripts/checks/check-comment-history.mjs" "node scripts/defects/replay.mjs DI-0018 DI-0034"; do echo "== $c"; $c > /tmp/c.txt 2>&1; x=$?; tail -n 2 /tmp/c.txt; echo "rc $x"; [ $x = 0 ] || s=1; done
fi
t "new"
git fetch -q --depth 1 origin 5fe8cda1c6da56fb96ac1629fbf564ffd652e6e7 && git checkout -q FETCH_HEAD -- tests
t "old"
echo "end: $s"; exit $s
