#!/usr/bin/env bash
PATH=/usr/bin:/mingw64/bin:$PATH
USAGE='usage: s4-g5r2.sh <checkout> <root> canary|label <batch> | postfix|draw <freeze 8 tasks dir> | residual | score'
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
SEALED=$ROOT/g5r2/sealed
RESIDUAL=$ROOT/g5r2/residual
RESIDUAL_MODEL=claude-opus-5-5
RESIDUAL_FLAGS=(-p --restricted --tools "" --strict-mcp-config --output-format json --model "$RESIDUAL_MODEL" --effort high)
WAVE=r2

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

must() {
  local label=$1 rc
  shift
  OUT=$("$@" 2>&1 < /dev/null)
  rc=$?
  [ "$rc" = 0 ] || die "G5R2 FAILED: $label exit $rc: $(last_line <<< "$OUT")"
}

count() {
  local out rc
  out=$(node "$CLI/g5r2-count.mjs" "$@" 2>&1 < /dev/null)
  rc=$?
  [ -z "$out" ] || echo "$out"
  [ "$rc" = 0 ] || die "G5R2 COUNT: $2 exit $rc" "$rc"
}

regrade_setup() {
  BOX_WAIT=${Z0_BOX_WAIT_S:-60}
  [[ $BOX_WAIT =~ ^[0-9]+$ ]] || die "G5R2: Z0_BOX_WAIT_S $BOX_WAIT must be a whole number of seconds"
  REPOS=${Z0_REPOS_FILE:-C:/eval-authors/r3-repos.json}
  [ -z "${Z0_REPOS_FILE:-}" ] || [ -f "$ROOT/DRYRUN" ] || die "G5R2: Z0_REPOS_FILE is set, but $ROOT holds no DRYRUN file; only a dry root may use it"
  [ -z "${Z0_BOX_CHECK:-}" ] || [ -f "$ROOT/DRYRUN" ] || die "G5R2: Z0_BOX_CHECK is set, but $ROOT holds no DRYRUN file; only a dry root may use it"
  BOXARGS=()
  [ -z "${Z0_BOX_CHECK:-}" ] || BOXARGS=(-BoxCheck "$Z0_BOX_CHECK")
  declare -gA TC=()
}

folder_of() {
  local marker=$ROOT/$1/done/$2
  [ -f "$marker" ] || die "G5R2: $marker is missing"
  FOLDER=$ROOT/$1/$(tr -d '\r\n' < "$marker")
}

each_unit() {
  local fn=$1 b d k keys first
  for b in 1 2 raise; do
    case $b in
      1 | 2) d=batch$b ;;
      raise) d=raise; [ ! -e "$ROOT/raise/NONE" ] || continue ;;
    esac
    must "keys $b" unit_record keys "$ROOT" "$b"
    keys=$OUT
    for k in $keys; do
      folder_of "$d" "$k"
      first=$FOLDER
      must "seeds $k" unit_record seeds "$first/leaks.json"
      # shellcheck disable=SC2086
      "$fn" "$d" "$k" "$first" $OUT
    done
  done
}

add_unit() {
  local d=$1 k=$2 s
  DIRS+=("$3") KEYS+=("$k") BATCHES+=("$d")
  shift 3
  for s; do
    folder_of "$d" "$k-e$s"
    DIRS+=("$FOLDER") KEYS+=("$k") BATCHES+=("$d")
  done
}

list_folders() {
  DIRS=() KEYS=() BATCHES=()
  each_unit add_unit
  [ ${#DIRS[@]} -gt 0 ] || die "G5R2: no run folder under $ROOT"
}

batch_list() { printf '%s\n' "${BATCHES[@]}" | uniq; }

call_line() {
  local f line=''
  for f in "$1/g5-$2.launch.txt" "$1/g5-$2.err"; do
    [ -s "$f" ] && line="$line ${f##*/}: $(last_line < "$f")"
  done
  echo "${line:- no output}"
}

regrade_call() {
  local folder=$1 k=$2 call=$3 rc try
  if [ -z "${TC[$k]:-}" ]; then
    must "toolchain $k" unit_record toolchain "$k" "$REPOS"
    TC[$k]=$OUT
  fi
  for try in 1 2; do
    powershell -NoProfile -ExecutionPolicy Bypass -File "$CLI/r4-launch/s4-regrade.ps1" -Checkout "$CHECKOUT" -Root "$ROOT" -Key "$k" -Toolchain "${TC[$k]}" -Folder "$folder" -Call "$call" "${BOXARGS[@]}" < /dev/null > "$folder/g5-$call.launch.txt" 2>&1
    rc=$?
    { [ "$rc" = 1 ] && [ "$try" = 1 ] && grep -q 'box check failed' "$folder/g5-$call.launch.txt"; } || return "$rc"
    echo "box check failed for ${folder##*/}, waiting ${BOX_WAIT}s"
    sleep "$BOX_WAIT"
  done
}

regrade_or_die() {
  local rc
  regrade_call "$@"
  rc=$?
  [ "$rc" = 0 ] || die "G5R2 FAILED: ${1##*/} $3 exit $rc:$(call_line "$1" "$3")"
}

postfix_folder() {
  local folder=$1 k=$2 pass rc
  if [ -f "$folder/run/runs.regraded.jsonl" ]; then
    echo "postfix ${folder##*/}: already written"
    return 0
  fi
  for pass in 1 2 3 4 5 6; do
    regrade_call "$folder" "$k" postfix
    rc=$?
    if [ "$rc" = 0 ]; then
      echo "postfix ${folder##*/}: written on pass $pass"
      return 0
    fi
    [ "$rc" = 4 ] || die "G5R2 POSTFIX FAILED: ${folder##*/} exit $rc:$(call_line "$folder" postfix)"
    grep -q 'retry: yes' "$folder/g5-postfix.err" || die "G5R2 POSTFIX: STOP, ${folder##*/} withheld with no retry:$(call_line "$folder" postfix)" 3
    echo "postfix ${folder##*/}: pass $pass withheld on setup errors, again"
  done
  die "G5R2 POSTFIX: STOP, ${folder##*/} withheld after pass 6" 3
}

merge_unit() {
  local d=$1 k=$2 first=$3 w=1 s reruns=()
  shift 3
  [ $# -gt 0 ] || return 0
  [ "$d" != raise ] || w=2
  for s; do
    folder_of "$d" "$k-e$s"
    reruns+=(--rerun-of "$FOLDER/run")
  done
  must "merge $k" node "$CLI/z0-merge.mjs" --first "$first/run" --leaks "$first/leaks.json" --first-off-pin "$first/off-pin.json" "${reruns[@]}" --out "$ROOT/merged/$d/$k-w$w" --regraded
  echo "merge $d/$k-w$w: regraded"
}

freeze8_of() {
  { [ $# -eq 1 ] && [ -d "$1" ]; } || die "$USAGE"
  FREEZE8=$(cygpath -m -a "$1") || die "$USAGE"
  FREEZE8=${FREEZE8%/}
}

cmd_postfix() {
  local i
  freeze8_of "$@"
  regrade_setup
  list_folders
  for i in "${!DIRS[@]}"; do postfix_folder "${DIRS[$i]}" "${KEYS[$i]}"; done
  for i in "${!DIRS[@]}"; do must "rebind ${DIRS[$i]##*/}" node "$CLI/z0-rebind.mjs" --folder "${DIRS[$i]}"; done
  each_unit merge_unit
  count --stage postfix --root "$ROOT" --freeze8 "$FREEZE8"
}

cmd_residual() {
  local rc msg
  [ $# -eq 0 ] || die "$USAGE"
  [ -f "$SEALED/residual-pairs.json" ] || die "G5R2 RESIDUAL: $SEALED/residual-pairs.json is missing; run postfix first"
  if ! grep -q '"pairId"' "$SEALED/residual-pairs.json"; then
    echo "residual: no residual pair, no call"
    return 0
  fi
  { [ ! -e "$SEALED/residual-start.json" ] && [ ! -e "$SEALED/residuals.json" ]; } || die "G5R2 RESIDUAL: STOP, the residual step already started; a second start is a stop for the founder" 3
  load_pins
  check_version
  { rm -rf "$RESIDUAL" && mkdir -p "$RESIDUAL/work"; } || die "G5R2 RESIDUAL: no empty folder at $RESIDUAL/work"
  printf '%s\n' "$CANARY_PROMPT" > "$RESIDUAL/canary-prompt.txt"
  ( cd "$RESIDUAL/work" && exec "$CLAUDE" "${RESIDUAL_FLAGS[@]}" ) < "$RESIDUAL/canary-prompt.txt" > "$SEALED/residual-canary.json" 2> "$SEALED/residual-canary.err"
  rc=$?
  [ "$rc" = 0 ] || die "G5R2 RESIDUAL: the canary call exited $rc: $(last_line < "$SEALED/residual-canary.err")"
  msg=$(rec canary "$SEALED/residual-canary.json" --model "$RESIDUAL_MODEL" 2>&1) || die "G5R2 RESIDUAL: STOP, $(last_line <<< "$msg")" 3
  echo "$msg"
  count --stage residual-start --root "$ROOT" --claude-version "$LABEL_VERSION" -- "${RESIDUAL_FLAGS[@]}"
  ( set -o noclobber; cd "$RESIDUAL/work" && exec "$CLAUDE" "${RESIDUAL_FLAGS[@]}" < "$RESIDUAL/stdin.txt" > "$SEALED/residual.stdout" 2> "$SEALED/residual.stderr" )
  rc=$?
  count --stage residual-seal --root "$ROOT" --exit "$rc"
}

cmd_draw() {
  local i d pool names files=()
  freeze8_of "$@"
  regrade_setup
  count --stage draw --root "$ROOT" --freeze8 "$FREEZE8"
  list_folders
  for i in "${!DIRS[@]}"; do
    [ -f "${DIRS[$i]}/run/g5/sealed/reader-r2.key.json" ] || regrade_or_die "${DIRS[$i]}" "${KEYS[$i]}" reader-draw-2
  done
  for d in $(batch_list); do
    pool=$ROOT/scored/g5r2/$d-$WAVE
    files+=("$pool/pairs/labels.tsv")
    [ ! -d "$pool/pairs" ] || continue
    names=()
    for i in "${!DIRS[@]}"; do
      [ "${BATCHES[$i]}" != "$d" ] || names+=("${DIRS[$i]##*/}@r2")
    done
    Z0_R4_BATCH=$ROOT/$d must "pool $d" node "$LABEL/g5-pool-r4.mjs" pool "$pool/pairs" "${names[@]}"
    echo "pool $d-$WAVE: ${#names[@]} folders"
  done
  die "G5R2 LABELS: ${#files[@]} files to fill: ${files[*]}" 7
}

cmd_score() {
  local i d
  [ $# -eq 0 ] || die "$USAGE"
  regrade_setup
  list_folders
  for d in $(batch_list); do
    must "place $d" bash "$LABEL/place-wave-r2.sh" --root "$ROOT" --checkout "$CHECKOUT" "$WAVE" "$d"
    echo "place $d-$WAVE: $(last_line <<< "$OUT")"
  done
  for i in "${!DIRS[@]}"; do
    regrade_or_die "${DIRS[$i]}" "${KEYS[$i]}" reader-score-2
    regrade_or_die "${DIRS[$i]}" "${KEYS[$i]}" grading
  done
  echo "score: reader round 2 scored and graded in ${#DIRS[@]} folders"
}

[[ $SUB =~ ^[a-z][a-z0-9_]*$ ]] && declare -F "cmd_$SUB" > /dev/null || die "$USAGE"
"cmd_$SUB" "$@"
