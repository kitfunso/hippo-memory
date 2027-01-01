set -o pipefail; export NO_COLOR=1
echo "cores $(nproc)"; free -g | sed -n 2p
for w in 4 6 8; do
  echo "== whole suite with $w test files at once"
  npx vitest run --maxWorkers=$w --reporter=json --outputFile=/tmp/r$w.json > /tmp/o$w.txt 2>&1; echo "rc $?"
  node -e '
const r=JSON.parse(require("fs").readFileSync("/tmp/r'$w'.json","utf8"));
const f=r.testResults.map(x=>[(x.endTime-x.startTime)/1000,x.name.replace(/.*\/tests\//,"")]).sort((a,b)=>b[0]-a[0]);
const end=Math.max(...r.testResults.map(x=>x.endTime));
console.log("wall s",((end-r.startTime)/1000).toFixed(1),"files",f.length,"sum of file s",f.reduce((a,x)=>a+x[0],0).toFixed(0),"passed",r.numPassedTests,"failed",r.numFailedTests);
for(const [s,n] of f.slice(0,8))console.log("  "+s.toFixed(1)+"  "+n);
for(const x of r.testResults)for(const a of x.assertionResults)if(a.status==="failed")console.log("  RED "+a.fullName.slice(0,150));'
done
exit 0
