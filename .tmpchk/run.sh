# the old head and the new one in turn on one machine; each built here
rc=0; export TEMP="$RUNNER_TEMP" TMP="$RUNNER_TEMP"
W=$(pwd)
git -C "$W" fetch -q origin feat/guard-checks
git -C "$W" worktree add -q --detach ../old c19520bec || { echo "no old head"; exit 1; }
npm --prefix ../old ci > /dev/null 2>&1 && npm --prefix ../old run -s build > /dev/null 2>&1 || { echo "old build failed"; exit 1; }
echo "== A/B"; node .tmpchk/speed.mjs 60 old=../old new=. || rc=1
D=$(ls -d .tmpchk/speed/new-*); for i in 1 2 3; do node .tmpchk/prof.mjs $D . ; done; node .tmpchk/prof.mjs $D . cpu; node .tmpchk/top.mjs "$(ls -t $D/*.cpuprofile | head -1)" | head -60
echo "== END rc $rc"; exit $rc
