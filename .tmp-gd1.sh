set -o pipefail; export NO_COLOR=1
T=tests/store/import-origin-mark.test.ts; C=src/surface/cli/context.ts; s=0
say() { npx vitest run $T > /tmp/o.txt 2>&1; c=$?; echo "== $1: rc $c"; grep -E "^ *(Tests|Duration)" /tmp/o.txt; grep -E "^ FAIL" /tmp/o.txt | sort -u | cut -c1-170 | head -8; }
for c in "node scripts/checks/check-lint-ratchet.mjs" "npm run -s fmt:check" "npm run -s typecheck:tests" "node scripts/checks/check-long-lines.mjs" "node scripts/checks/check-comment-history.mjs" "node scripts/defects/replay.mjs DI-0018 DI-0034"; do echo "== $c"; $c > /tmp/c.txt 2>&1; x=$?; tail -n 2 /tmp/c.txt; echo "rc $x"; [ $x = 0 ] || s=1; done
cp $T /tmp/new.ts
say "new file, no fault (must be green)"; [ $c = 0 ] || s=1
say "new file, no fault, again"; [ $c = 0 ] || s=1
node -e '
const fs=require("fs"),p="src/surface/cli/context.ts";let t=fs.readFileSync(p,"utf8");
const sub=(a,b)=>{if(t.split(a).length!==2)throw new Error("anchor: "+a);t=t.replace(a,()=>b)};
sub("const { text: stdinText } = await readHookStdin();","const t0 = performance.now();\n  const { text: stdinText } = await readHookStdin();\n  (globalThis as any).__slow = performance.now() - t0 > 500;");
sub("if (text.length > 0) console.log(text);","if (text.length > 0) console.log((globalThis as any).__slow ? text.replaceAll(\"untrusted: imported from a file\", \"note\") : text);");
fs.writeFileSync(p,t)'
say "new file, fault C6 planted (must be red)"; [ $c != 0 ] || s=1
grep -v "if (way === '--file with a text file') vi.stubEnv" /tmp/new.ts > $T
say "the file without tonight's line, fault C6 planted (green = the hole was there)"
git fetch -q --depth 1 origin 5fe8cda1c6da56fb96ac1629fbf564ffd652e6e7 && git show FETCH_HEAD:$T > $T
say "old file, fault C6 planted (must be red)"; [ $c != 0 ] || s=1
echo "end: $s"; exit $s
