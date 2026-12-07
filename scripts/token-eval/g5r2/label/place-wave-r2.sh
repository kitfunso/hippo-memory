#!/bin/bash
set -u
PATH=/usr/bin:/mingw64/bin:$PATH
USAGE='usage: place-wave-r2.sh --root <root> --checkout <checkout> <wave> <batch>'
usage() { echo "$USAGE"; exit 1; }

ROOT='' CHECKOUT=''
while [ $# -gt 0 ]; do
  case $1 in
    --root) [ $# -ge 2 ] || usage; ROOT=$2; shift 2 ;;
    --checkout) [ $# -ge 2 ] || usage; CHECKOUT=$2; shift 2 ;;
    -*) usage ;;
    *) break ;;
  esac
done
{ [ -n "$ROOT" ] && [ -n "$CHECKOUT" ] && [ $# -eq 2 ]; } || usage
W=$1 B=$2
[[ $W =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && $B =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || usage
ROOT=$(cygpath -m -a "$ROOT") || usage
CHECKOUT=$(cygpath -m -a "$CHECKOUT") || usage
ROOT=${ROOT%/}
CHECKOUT=${CHECKOUT%/}

LABEL=$CHECKOUT/scripts/token-eval/g5r2/label
POOL=$ROOT/scored/g5r2/$B-$W
D=$POOL/pairs
F=$D/labels.tsv
MAP=$POOL/g5-pool-map.json
RECORD=$POOL/launch-record.json
export Z0_CHECKOUT=$CHECKOUT

fail() { echo "STOP wave $W batch $B: $*"; exit 1; }
last_line() { tr -d '\r' | grep -v '^[[:space:]]*$' | tail -n 1; }
pooler() { node "$LABEL/g5-pool-r4.mjs" "$@" < /dev/null; }
rec() { node "$LABEL/launch-record.mjs" "$@" < /dev/null; }
unit_record() { node "$CHECKOUT/scripts/token-eval/z0-unit-record.mjs" "$@" < /dev/null; }

[ -f "$LABEL/label-pins.sh" ] || fail "$LABEL/label-pins.sh is missing"
. "$LABEL/label-pins.sh"
[ -n "$LABEL_BRIEF_SHA256" ] || fail "the brief sha256 is not pinned in $LABEL/label-pins.sh"
[ -d "$D" ] || fail "$D is missing"
[ -f "$F" ] || fail "$F is missing"
[ -f "$MAP" ] || fail "$MAP is missing"

extra=$(find "$D" -mindepth 1 -maxdepth 1 -printf '%f\n' | grep -v -c -E '^(q[0-9]+\.md|labels\.tsv)$')
[ "$extra" = 0 ] || fail "the session folder holds $extra files besides q*.md and labels.tsv"

[ -f "$RECORD" ] || fail "no launch record at $RECORD"
msg=$(rec check "$RECORD" --flags "$LABEL_FLAGS" --version "$LABEL_VERSION" --brief-sha "$LABEL_BRIEF_SHA256" --model "$LABEL_MODEL" --labels "$F" 2>&1) || fail "$(last_line <<< "$msg")"
echo "$msg"

scan=$(pooler scan "$F" "$D"/q*.md 2>&1) || fail "$(last_line <<< "$scan")"
echo "$scan"

want=$(ls "$D"/q*.md | wc -l)
rows=$(tr -d '\r' < "$F" | awk -F'\t' 'NR>1 && $1!=""' | wc -l)
bad=$(tr -d '\r' < "$F" | awk -F'\t' 'NR>1 && $1!="" && $2 !~ /^(pass|fail|na)$/' | wc -l)
[ "$want" -gt 0 ] || fail "no pair files"
[ "$rows" = "$want" ] || fail "reader rows $rows of $want"
[ "$bad" = 0 ] || fail "reader $bad rows with an empty or unknown label"
echo "reader rows $rows labels $(tr -d '\r' < "$F" | awk -F'\t' 'NR>1{print $2}' | sort | uniq -c | tr -s ' ' | tr '\n' ' ')"

pooler split "$D" > /dev/null || fail "reader split"
folders=$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log([...new Set(m.map((x)=>x.folder))].sort().join("\n"))' "$MAP" < /dev/null) || fail "$MAP does not read"
[ -n "$folders" ] || fail "$MAP names no folder"

while read -r f; do
  [[ $f == *@r2 ]] || fail "$f is not a round 2 folder (name@r2)"
  name=${f%@r2}
  t=$ROOT/$B/$name/run/g5/reader-r2/labels.tsv
  n=$POOL/labels-$f.tsv
  [ -f "$t" ] || fail "$name reader-r2 labels.tsv is missing"
  [ -f "$n" ] || fail "$f: split wrote no labels file"
  [ "$(head -n 1 "$t")" = "$(head -n 1 "$n")" ] || fail "$name reader-r2 header differs"
  diff <(awk -F'\t' 'NR>1{print $1}' "$t") <(awk -F'\t' 'NR>1{print $1}' "$n") > /dev/null || fail "$name reader-r2 ids differ"
done <<< "$folders"

while read -r f; do
  name=${f%@r2}
  t=$ROOT/$B/$name/run/g5/reader-r2/labels.tsv
  n=$POOL/labels-$f.tsv
  before=$(unit_record labels "$t" 2>&1 | last_line | awk '{print $2}')
  cp "$n" "$t"
  after=$(unit_record labels "$t" 2>&1 | last_line)
  [[ $after == "labels filled"* ]] || fail "$name reader-r2 record after copy: $after"
  echo "$name reader-r2: was $before, now filled"
done <<< "$folders"

echo "wave $W batch $B placed, hash $(sha256sum < "$F" | cut -c1-16)"
