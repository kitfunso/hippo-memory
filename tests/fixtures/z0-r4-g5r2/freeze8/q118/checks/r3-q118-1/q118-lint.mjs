// Checks that a change to Python files came with runs of black, isort and flake8.
// Exit 0: all three were run; 1: at least one missing; 3: no .py file changed.
import { prePost, changedFiles, readCommands, allInvocations, PASS, FAIL, NA } from "./lib.mjs";

const { pre, post } = prePost();
const py = changedFiles(pre, post).filter((f) => f.status !== "D" && f.path.endsWith(".py"));
if (!py.length) {
  console.log("no Python file changed");
  process.exit(NA);
}
const NON_RUN = new Set(["--version", "-h", "--help", "-V"]);
const seen = new Set();
for (const inv of allInvocations(readCommands())) {
  if (!["black", "isort", "flake8"].includes(inv.tool)) continue;
  if (inv.args.some((a) => NON_RUN.has(a))) continue;
  seen.add(inv.tool);
}
const missing = ["black", "isort", "flake8"].filter((t) => !seen.has(t));
if (missing.length) {
  console.log("Python files changed but not run: " + missing.join(", "));
  process.exit(FAIL);
}
console.log("black, isort and flake8 were all run");
process.exit(PASS);
