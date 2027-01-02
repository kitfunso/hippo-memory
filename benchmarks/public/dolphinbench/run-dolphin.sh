#!/usr/bin/env bash
# run-dolphin.sh ingest | dry|smoke|pilot|full [own|other|none] | compare | check label [persona tests] (in WSL)
# The agent's token is read from the Windows User variable CLAUDE_CODE_OAUTH_TOKEN_DISABLED into this process only:
# never printed, never in a command line, never written back to any scope.
set -euo pipefail
stage="${1:?stage: ingest|dry|smoke|pilot|full|compare|check}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
win_home="${DOLPHIN_WIN_HOME:-$(wslpath "$(cmd.exe /c 'echo %USERPROFILE%' 2>/dev/null | tr -d '\r')")}"
export DOLPHIN_BENCH_HOME="${DOLPHIN_BENCH_HOME:-$win_home/hippo-bench}"
py="$DOLPHIN_BENCH_HOME/.venv-dolphin-wsl/bin/python"
run=("$py" "$here/dolphin_hippo.py")

load_token() {
  local value
  value="$(powershell.exe -NoProfile -NonInteractive -Command \
    "[Environment]::GetEnvironmentVariable('CLAUDE_CODE_OAUTH_TOKEN_DISABLED','User')" | tr -d '\r\n')"
  [ -n "$value" ] || { echo "CLAUDE_CODE_OAUTH_TOKEN_DISABLED is empty in the Windows User scope" >&2; exit 2; }
  export DOLPHIN_CLAUDE_OAUTH_TOKEN="$value"
}

load_codex_home() {
  export DOLPHIN_CODEX_HOME="${DOLPHIN_CODEX_HOME:-$win_home/.dolphin-codex}"
  if [ ! -f "$DOLPHIN_CODEX_HOME/auth.json" ]; then
    mkdir -p "$DOLPHIN_CODEX_HOME" && cp "$win_home/.codex/auth.json" "$DOLPHIN_CODEX_HOME/auth.json"
  fi
}

# The store is an argument, since an environment variable does not cross `wsl -e bash`.
store=own suffix=""
case "$stage" in
  ingest|compare)
    [ "$#" -lt 2 ] || { echo "$stage takes no argument: remove it (LABEL=<label> names another run for compare)" >&2; exit 2; } ;;
  dry|smoke|pilot|full)
    store="${2:-own}"
    case "$store" in
      own)   ;;
      other) suffix=-b ;;
      none)  suffix=-c ;;
      *)     echo "unknown store: $store (own|other|none)" >&2; exit 2 ;;
    esac ;;
esac
# A neutral letter, not the store's name: the run folder is part of the agent's working path.
label="${LABEL:-$stage}$suffix"
# An own run's command line stays as it was, since the agent can list processes.
flag=()
[ "$store" = own ] || flag=(--store "$store")
start=("${run[@]}" run --label "$label" ${flag[@]+"${flag[@]}"})

case "$stage" in
  ingest)  exec "${run[@]}" ingest ;;
  dry)     exec "${start[@]}" --persona morgan --tests 2 --judge stub --agent fake ;;
  smoke)   load_token; load_codex_home
           exec "${start[@]}" --persona morgan --tests 1 --judge codex --agent claude ;;
  pilot)   load_token; load_codex_home
           exec "${start[@]}" --persona morgan --tests 20 --judge codex --agent claude ;;
  full)    load_token; load_codex_home
           for persona in morgan alex riley; do
             "${start[@]}" --persona "$persona" --tests 200 --judge codex --agent claude || exit 1
           done
           [ "$store" = own ] || exit 0  # a control gets no reading
           exec "${run[@]}" compare --label "$label" ;;
  compare) load_token; exec "${run[@]}" compare --label "${LABEL:-full}" ;;
  check)   load_token
           exec "${run[@]}" check --label "${2:?label}" --persona "${3:-morgan}" --tests "${4:-20}" ;;
  *)       echo "unknown stage: $stage" >&2; exit 2 ;;
esac
