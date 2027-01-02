# on Windows (and elsewhere): the guard, rule-page and hook tests, the speed marks, and the package for the live run
rc=0; if [ "${RUNNER_OS:-}" = Windows ]; then export TEMP="$RUNNER_TEMP" TMP="$RUNNER_TEMP"; fi
npx vitest run tests/guards tests/rule-page tests/hooks tests/cli/cli-flag-values-sites.test.ts tests/store/doctor.test.ts > "$RUNNER_TEMP/t" 2>&1 || rc=1
grep -E "^ FAIL|Tests |Test Files|no tests" "$RUNNER_TEMP/t" | sort -u | head -40; [ $rc = 0 ] || grep -A30 "^ FAIL" "$RUNNER_TEMP/t" | head -150
mkdir -p "$RUNNER_TEMP/out" && npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/out" > /dev/null 2>&1; ls -la "$RUNNER_TEMP/out"
echo "== SPEED"; node .tmpchk/bar2.mjs bin/hippo.js || rc=1
echo "== END rc $rc"; exit $rc
