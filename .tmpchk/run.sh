# three heads in turn on one machine: round 1, one git call less, both git calls at once; each built here
rc=0; export TEMP="$RUNNER_TEMP" TMP="$RUNNER_TEMP"
W=$(pwd)
git -C "$W" fetch -q origin feat/guard-checks
build() {
  git -C "$W" worktree add -q --detach "../$1" "$2" || { echo "no head $2"; exit 1; }
  npm --prefix "../$1" ci > /dev/null 2>&1 && npm --prefix "../$1" run -s build > /dev/null 2>&1 || { echo "build of $1 failed"; exit 1; }
}
build old c19520bec; build new 9b109cd36
echo "== A/B/C"; node .tmpchk/speed.mjs 60 old=../old new=../new mended=. || rc=1
mkdir -p "$RUNNER_TEMP/out" && npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/out" > /dev/null 2>&1 || rc=1
echo "== END rc $rc"; exit $rc
