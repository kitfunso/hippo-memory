set -o pipefail; export NO_COLOR=1
bash .tmpchk/rank-run.sh "rank_dump.py L" "rank_dump.py A" "rank_dump.py B"
