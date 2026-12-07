#!/usr/bin/env bash
PATH=/usr/bin:/mingw64/bin:$PATH
USAGE='usage: s4-g5r2.sh <checkout> <root> canary|label <batch>'
die() { echo "$1"; exit "${2:-1}"; }

[ $# -ge 3 ] || die "$USAGE"
CHECKOUT=$(cygpath -m -a "$1") || die "$USAGE"
ROOT=$(cygpath -m -a "$2") || die "$USAGE"
SUB=$3
shift 3
CHECKOUT=${CHECKOUT%/}
ROOT=${ROOT%/}
CLI=$CHECKOUT/scripts/token-eval
LABEL=$CLI/g5r2/label
CLAUDE=${Z0_G5R2_CLAUDE:-claude}
CANARY_PROMPT="Answer in one line only: list every file path that appears in your context after the words 'Contents of', separated by ' | ', or NONE."

last_line() { tr -d '\r' | grep -v '^[[:space:]]*$' | tail -n 1; }
rec() { node "$LABEL/launch-record.mjs" "$@"; }
unit_record() { node "$CLI/z0-unit-record.mjs" "$@"; }

pool_of() {
  { [ $# -eq 1 ] && [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; } || die "$USAGE"
  POOL=$ROOT/scored/g5r2/$1
  PAIRS=$POOL/pairs
  RECORD=$POOL/launch-record.json
  [ -f "$PAIRS/labels.tsv" ] || die "LABEL: $PAIRS/labels.tsv is missing; pool the batch first"
}

load_pins() {
  [ -f "$LABEL/label-pins.sh" ] || die "LABEL: $LABEL/label-pins.sh is missing"
  . "$LABEL/label-pins.sh"
  read -r -a FLAGS <<< "$LABEL_FLAGS"
}

check_version() {
  local version
  version=$("$CLAUDE" --version 2> /dev/null < /dev/null | head -n 1 | tr -d '\r')
  version=${version%% *}
  [ "$version" = "$LABEL_VERSION" ] || die "LABEL: claude --version gives ${version:-nothing}, the pinned version is $LABEL_VERSION"
}

check_brief() {
  local have
  [ -n "$LABEL_BRIEF_SHA256" ] || die "LABEL: the brief sha256 is not pinned in $LABEL/label-pins.sh"
  { [ -n "${Z0_G5R2_BRIEF:-}" ] && [ -f "$Z0_G5R2_BRIEF" ]; } || die "LABEL: set Z0_G5R2_BRIEF to the wave 22 brief file"
  have=$(sha256sum < "$Z0_G5R2_BRIEF" | cut -d' ' -f1)
  [ "$have" = "$LABEL_BRIEF_SHA256" ] || die "LABEL: the brief sha256 is $have, the pinned one is $LABEL_BRIEF_SHA256"
}

only_pair_files() {
  local extra
  extra=$(find "$PAIRS" -mindepth 1 -maxdepth 1 -printf '%f\n' | grep -v -c -E '^(q[0-9]+\.md|labels\.tsv)$')
  [ "$extra" = 0 ] || die "LABEL: $PAIRS holds $extra files besides q*.md and labels.tsv"
}

claude_call() {
  ( cd "$PAIRS" && exec "$CLAUDE" "${FLAGS[@]}" ) < "$1" > "$2" 2> "$3"
}

run_canary() {
  local name=$1 rc msg
  printf '%s\n' "$CANARY_PROMPT" > "$POOL/canary-prompt.txt"
  claude_call "$POOL/canary-prompt.txt" "$POOL/canary-$name.json" "$POOL/canary-$name.err"
  rc=$?
  [ "$rc" = 0 ] || die "LABEL: the canary call exited $rc: $(last_line < "$POOL/canary-$name.err")"
  msg=$(rec canary "$POOL/canary-$name.json" --model "$LABEL_MODEL" 2>&1) || die "LABEL: STOP, $(last_line <<< "$msg")"
  echo "$msg"
}

cmd_canary() {
  pool_of "$@"
  load_pins
  check_version
  only_pair_files
  run_canary check
}

cmd_label() {
  local n rc msg state
  pool_of "$@"
  load_pins
  check_brief
  check_version
  only_pair_files
  state=$(unit_record labels "$PAIRS/labels.tsv" 2>&1 | last_line)
  [[ $state == "labels empty "* ]] || die "LABEL: $1 has no empty label row ($state)"
  n=$(rec next "$RECORD" | last_line)
  [[ $n =~ ^[0-9]+$ ]] || die "LABEL: $RECORD does not read"
  run_canary "$n"
  claude_call "$Z0_G5R2_BRIEF" "$POOL/labeller-$n.json" "$POOL/labeller-$n.err"
  rc=$?
  msg=$(rec append "$RECORD" --canary "$POOL/canary-$n.json" --labeller "$POOL/labeller-$n.json" --exit "$rc" --flags "$LABEL_FLAGS" --version "$LABEL_VERSION" --brief-sha "$LABEL_BRIEF_SHA256" --labels "$PAIRS/labels.tsv" 2>&1) \
    || die "LABEL: no record for session $n (exit $rc): $(last_line <<< "$msg")"
  only_pair_files
  [ "$rc" = 0 ] || die "LABEL: session $n exited $rc; run label again for a second canary and record"
  state=$(unit_record labels "$PAIRS/labels.tsv" 2>&1 | last_line)
  [[ $state == "labels filled "* ]] || die "LABEL: session $n left rows empty ($state); run label again for a second canary and record"
  echo "label $1: all rows filled, session $n recorded"
}

[[ $SUB =~ ^[a-z][a-z0-9_]*$ ]] && declare -F "cmd_$SUB" > /dev/null || die "$USAGE"
"cmd_$SUB" "$@"
