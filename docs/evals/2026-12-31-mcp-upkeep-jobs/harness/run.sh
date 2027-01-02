#!/bin/bash
# Starts one run: a fresh store and one open chat. usage: run.sh <repo> <jobs.json> <job id> <run name>
set -eu
here=$(dirname "$(readlink -f "$0")")
dir=/tmp/runs/$4
meta=/tmp/arm/$4.json
[ ! -e "$dir" ] || { echo "$dir is there already"; exit 1; }
mkdir -p "$dir"
export NODE_NO_WARNINGS=1
node "$here/seed.mjs" "$1" "$2" "$3" "$dir" "$meta"
cp "$here/hippo.mjs" "$dir/hippo.mjs"
nohup node "$here/chat.mjs" "$meta" > "/tmp/arm/$4.log" 2>&1 &
for _ in $(seq 1 100); do [ -S "$dir/chat.sock" ] && break; sleep 0.1; done
[ -S "$dir/chat.sock" ] && echo "$4 ready"
