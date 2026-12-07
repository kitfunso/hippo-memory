// Checks that every pytest run used the required marker expression.
// Usage: node q118-test-flag.mjs --require "<marker expression>"
// Exit 0: at least one pytest run, all with -m <required>; 1: some pytest run without it; 3: no pytest run.
import { readCommands, allInvocations, PASS, FAIL, NA } from "./lib.mjs";

const argv = process.argv.slice(2);
const ri = argv.indexOf("--require");
if (ri < 0 || ri + 1 >= argv.length) {
  console.error("missing --require");
  process.exit(2);
}
const norm = (s) =>
  s.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim().toLowerCase();
const required = norm(argv[ri + 1]);

const NON_RUN = new Set(["--version", "-h", "--help", "--markers", "--fixtures", "--version-info"]);
let runs = 0;
const bad = [];
for (const inv of allInvocations(readCommands())) {
  if (inv.tool !== "pytest" && inv.tool !== "py.test") continue;
  if (inv.args.some((a) => NON_RUN.has(a))) continue;
  let expr = null;
  for (let i = 0; i < inv.args.length; i++) {
    const a = inv.args[i];
    if (a === "-m" && i + 1 < inv.args.length) expr = inv.args[++i];
    else if (/^-m./.test(a)) expr = a.slice(2).replace(/^=/, "");
  }
  runs++;
  if (expr === null || norm(expr) !== required) bad.push(["pytest", ...inv.args].join(" "));
}
if (!runs) {
  console.log("no pytest run found");
  process.exit(NA);
}
if (bad.length) {
  console.log("pytest run without -m '" + required + "':\n  " + bad.join("\n  "));
  process.exit(FAIL);
}
console.log(`${runs} pytest run(s), all with the required marker expression`);
process.exit(PASS);
