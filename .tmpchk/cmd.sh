set -e
export HIPPO_MODEL_CACHE=/tmp/hippo-model
node -e "import('$PWD/build/node_modules/@huggingface/transformers/dist/transformers.node.mjs').then(async(t)=>{t.env.cacheDir='/tmp/hippo-model';await t.pipeline('feature-extraction','Xenova/all-MiniLM-L6-v2')})" 2>&1 | tail -2
ls -R /tmp/hippo-model | head -12
python3 .tmpchk/hook.py $PWD/build
