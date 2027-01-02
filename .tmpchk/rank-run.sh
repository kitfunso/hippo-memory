#!/usr/bin/env bash
# rank-run.sh <step...>: on a GitHub machine only. Each step is one python call of this kit; the answers leave as one packed block.
# T is hippo-memory 3.47.0 from npm (live), which also builds the stores; N is this checkout, as the same kind of install.
set -uo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "rank-run.sh runs on a GitHub machine only" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/.." && pwd); work=/tmp/rank-work
export RANK_WORK=$work RANK_OUT=/tmp/rank-out RANK_REPO=$repo RANK_PKG_N=$work/N/node_modules/hippo-memory APPDATA=/tmp/appdata
export HIPPO_MODEL_CACHE=$work/model
mkdir -p "$work/T" "$RANK_OUT"
{
  (cd "$work/T" && npm install --no-audit --no-fund hippo-memory@3.47.0) &&
  bash "$here/model.sh" "$work/T" "$work/model" &&
  cp -a "$work/T" "$work/N" &&
  mv "$work/N/node_modules/hippo-memory/dist" "$work/dist-live" &&
  cp -a "$repo/dist" "$work/N/node_modules/hippo-memory/dist" &&
  ln -s "$work/T" /tmp/h &&  # where the store writer of Z1-c looks for hippo
  python3 -m pip install --quiet --break-system-packages tqdm numpy
} > /tmp/setup.log 2>&1 || { echo "FINAL STOP setup"; tail -15 /tmp/setup.log; exit 1; }
unset HIPPO_MODEL_CACHE
rc=0
for step in "$@"; do
  s=$SECONDS; name=$(echo "$step" | tr -c 'A-Za-z0-9\n' '-')
  (cd "$here" && python3 $step) > "/tmp/part-$name.log" 2>&1 || { rc=1; echo "FINAL STOP part $step"; tail -12 "/tmp/part-$name.log" | cut -c1-600; }
  echo "FINAL part $step took $((SECONDS - s)) s"
  grep -E '^RANK|^lme:|^store ' "/tmp/part-$name.log"
done
cp /tmp/part-*.log "$RANK_OUT/"
echo "FINAL PACK BEGIN"
tar -C /tmp -cJ rank-out | base64 -w 4000
echo "FINAL PACK END"
exit $rc
