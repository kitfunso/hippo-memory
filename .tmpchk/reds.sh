bad=0
red() { sed -i "$3" "$2"; if git diff --quiet -- src; then echo "NO CHANGE: $1"; bad=1; return; fi
 if ! npm run build > /tmp/b 2>&1; then echo "BUILD FAILS: $1"; tail -3 /tmp/b; bad=1; git checkout -q -- src; return; fi
 npx vitest run $4 -t "$5" > /tmp/o 2>&1; if [ $? = 0 ]; then echo "NOT RED: $1"; bad=1; else echo "red: $1: $(grep -E 'Tests  ' /tmp/o | tr -s ' ')"; fi; git checkout -q -- src; }
red read-powershell src/surface/hooks-install/rules/codex-wrapper.ts 's/return powerShell\.replaceAll(.*);$/return powerShell;/' tests/hooks/codex-wrapper-metadata.test.ts "reads back the hippo path it wrote"
red read-sh src/surface/hooks-install/rules/codex-wrapper.ts 's/return sh\.replace(.*);$/return sh;/' tests/hooks/codex-wrapper-metadata.test.ts "reads back the hippo path it wrote"
red read-cmd-beside src/surface/hooks-install/rules/codex-wrapper.ts 's/const beside = .%~dp0.;$/const beside = wrapperDir;/' tests/hooks/codex-wrapper-metadata.test.ts "reads back the hippo path it wrote"
red read-cmd-quote src/surface/hooks-install/rules/codex-wrapper.ts 's/: cmd\.replaceAll(.*);$/: cmd;/' tests/hooks/codex-wrapper-metadata.test.ts "reads back the hippo path it wrote"
exit $bad
