set -o pipefail; export NO_COLOR=1
set -e
echo "== tests of the change, with no embedder installed"
npx vitest run tests/embeddings/model-thread.process.test.ts tests/embeddings/embedding-provider.test.ts tests/server/context-prompt-vector.server.test.ts tests/store/context-global-read-order.test.ts tests/surface/bundle.process.test.ts tests/store/import-origin-mark.test.ts 2>&1 | tail -n 14
R=$(node -p 'process.cwd().replace(/\\/g,"/")'); D=$(dirname "$R"); T=@huggingface/transformers@4.3.2
P=$(git cat-file -p HEAD | sed -n 's/^parent //p'); git fetch -q --depth 1 origin "$P"; git worktree add -q "$D/old" "$P"
(cd "$D/old" && npm ci --silent --no-audit --no-fund && npm run build > /dev/null)
for a in new old; do
  mkdir -p "$D/pk-$a" "$D/i-$a"; [ $a = new ] && S=$R || S=$D/old
  (cd "$S" && npm pack --ignore-scripts --silent --pack-destination "$D/pk-$a" > /dev/null)
  (cd "$D/i-$a" && echo '{}' > package.json && npm install --silent --no-audit --no-fund "$D/pk-$a/"*.tgz $T)
done
N=$D/i-new/node_modules; O=$D/i-old/node_modules; C=@huggingface/transformers/.cache
W=$D/world; node .tmpchk/seed.mjs "$R" "$N/hippo-memory" "$W" 1000
echo "== a real download, as a user gets it"
export HIPPO_SKIP_SCHEDULE=1 HIPPO_SKIP_AUTO_INTEGRATIONS=1
h() { (cd "$W/alder" && HOME=$W/home USERPROFILE=$W/home HIPPO_HOME=$W/home/.hippo node "$N/hippo-memory/bin/hippo.js" "$@"); }
h embed 2>&1 | tail -n 2; h embed --global 2>&1 | tail -n 2
ls -l "$N/$C/Xenova/all-MiniLM-L6-v2" "$N/$C/Xenova/all-MiniLM-L6-v2/onnx"
Y=$(node -p 'new Date(Date.now()-864e5).toISOString()')
HIPPO_FAKE_NOW=$Y h sleep > /dev/null 2>&1 || echo "sleep rc $?"; HIPPO_FAKE_NOW=$Y h sleep --global > /dev/null 2>&1 || echo "sleep global rc $?"
cp -r "$N/$C" "$O/$C"
echo "== the real model against the package, bit for bit, two times"
npm install --silent --no-save --no-audit --no-fund $T
export HIPPO_REQUIRE_MODEL_CACHE=1 HIPPO_TEST_MODEL_CACHE="$N/$C"
L="npx vitest run tests/embeddings/local-cache.process.test.ts"
e=0; $L 2>&1 | tail -n 40 || e=1; $L 2>&1 | tail -n 8 || e=1
echo "== old against new, installed packages, 1,000 notes in each store"
node .tmpchk/time.mjs "$O/hippo-memory" "$N/hippo-memory" "$W" 40 || e=1
if [ "$RUNNER_OS" = Linux ]; then
  plant() {
    cp "$2" /tmp/keep.ts; sed -i "$3" "$2"; cmp -s "$2" /tmp/keep.ts && { echo "PLANT $1: nothing changed"; e=1; }
    npx tsc > /dev/null 2>&1 || true; npx rolldown -c rolldown.config.mjs > /dev/null 2>&1 || echo "no bundle"
    if $4 > /tmp/plant.log 2>&1; then echo "PLANT $1: NOT CAUGHT"; e=1; else echo "PLANT $1: caught"; grep -E '^ *(FAIL|×)' /tmp/plant.log | head -n 2; fi
    cp /tmp/keep.ts "$2"
  }
  plant "length summed in 64 bits" src/infra/model-thread-entry.ts 's/const length = new Float32Array(1);/const length = [0];/' "$L"
  plant "a busy thread does not hold the process" src/infra/model-thread.ts 's/thread.ref();/thread.unref();/' "$L"
  plant "any version may run on the thread" src/infra/model-thread.ts 's/  if (known) return/  if (known || true) return/' "npx vitest run tests/embeddings/model-thread.process.test.ts"
fi
exit $e
