# red: the new tests on the old source; green: on the new source; then the push list
rc=0
git apply -R .tmpchk/mend.patch && npm run -s build:dist > /tmp/b 2>&1 && echo "== RED RUN (old source)" || tail /tmp/b
npx vitest run tests/guards tests/rule-page > /tmp/red 2>&1
grep -E "^ +(×|FAIL)|^ FAIL|Tests |Test Files" /tmp/red | sort -u | head -40
git apply .tmpchk/mend.patch && npm run -s build:dist > /tmp/b 2>&1 && echo "== GREEN RUN (new source)" || tail /tmp/b
npx vitest run tests/guards tests/rule-page tests/util/typed-words.test.ts tests/hooks tests/cli/cli-flag-values-sites.test.ts tests/store/doctor.test.ts > /tmp/green 2>&1 || rc=1
grep -E "^ FAIL|Tests |Test Files" /tmp/green | sort -u | head -60; grep -q "no tests" /tmp/green && tail -30 /tmp/green; [ $rc = 0 ] || grep -A30 "^ FAIL" /tmp/green | head -150
for c in lint-ratchet comment-history error-text caught-error-logs long-lines floating-promises row-casts floating-api store-port test-only-exports test-stores test-env agent-inventory readme-npm-window dist-imports hook-block-hashes cli-start; do node scripts/checks/check-$c.mjs > /tmp/o 2>&1 || { rc=1; echo "CHECK $c"; tail -15 /tmp/o; }; done
for s in lint typecheck:tests check:dts check:deps; do npm run -s $s > /tmp/o 2>&1 || { rc=1; echo "RUN $s"; tail -25 /tmp/o; }; done
git fetch -q --unshallow --tags origin; node website/scripts/check-readme-sync.mjs || rc=1
node scripts/invariants/index.mjs --check || rc=1
node scripts/defects/replay.mjs --check-patches | tail -5 || rc=1
npx oxfmt src tests scripts bin > /dev/null 2>&1; git diff -- src tests > /tmp/fmt; [ ! -s /tmp/fmt ] || { rc=1; echo "== FORMAT"; cat /tmp/fmt; }
echo "== END rc $rc"; exit $rc
