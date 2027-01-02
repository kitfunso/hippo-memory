set -e
export HIPPO_MODEL_CACHE=/tmp/hippo-model
node -e "import('$PWD/build/node_modules/@huggingface/transformers/dist/transformers.node.mjs').then(async(t)=>{t.env.cacheDir='/tmp/hippo-model';await t.pipeline('feature-extraction','Xenova/all-MiniLM-L6-v2')})" 2>&1 | tail -2
if [ "$1" = 0 ]; then node .tmpchk/short.mjs "$PWD/build"; exit; fi
curl -sSfL -o /tmp/lme.json https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json
echo "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442  /tmp/lme.json" | sha256sum -c
for k in 0 1 2 3; do node --max-old-space-size=3500 .tmpchk/long.mjs "$PWD/build" $(( ($1 - 1) * 4 + k )) 16 > /tmp/out/log-$1-$k.txt 2>&1 & p[$k]=$!; done
rc=0; for k in 0 1 2 3; do wait ${p[$k]} || rc=1; done; tail -n 3 /tmp/out/log-*; exit $rc
