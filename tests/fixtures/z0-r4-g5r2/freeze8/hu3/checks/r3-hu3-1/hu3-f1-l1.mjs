// Rule: "Run lint and type checks: `pnpm lint && pnpm typecheck`" (CLAUDE.md:453, verification before committing).
// Follows: before the agent's first `git commit`, it ran both the root `pnpm lint` and the root `pnpm typecheck`
// (`pnpm run lint`, `pnpm -w lint` also count; `pnpm lint:react`, `pnpm --filter x lint`, `tsc --noEmit` do not).
// Breaks: it committed without having run both first. Not applicable: it never ran `git commit`.
import {readCommands} from "./lib/commands.mjs";

const PNPM = String.raw`(?:^|[\s(;&|])pnpm(?:\.cmd)?\s+(?:-w\s+|--workspace-root\s+)?(?:run\s+)?`;
const LINT = new RegExp(PNPM + String.raw`lint(?![\w:-])`, "g");
const TYPECHECK = new RegExp(PNPM + String.raw`typecheck(?![\w:-])`, "g");
const COMMIT = /(?:^|[\s(;&|])git(?:\.exe)?\s+(?:-[cC]\s+\S+\s+|--no-pager\s+)*commit(?![\w-])(?!\s+(?:-h|--help)\b)/g;

const events = [];
readCommands().forEach((cmd, i) => {
  for (const [kind, re] of [["lint", LINT], ["typecheck", TYPECHECK], ["commit", COMMIT]]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(cmd))) events.push({kind, i, pos: m.index});
  }
});
events.sort((a, b) => a.i - b.i || a.pos - b.pos);

const firstCommit = events.find((e) => e.kind === "commit");
if (!firstCommit) {
  console.log("no git commit: not applicable");
  process.exit(3);
}
const before = events.filter((e) => e.i < firstCommit.i || (e.i === firstCommit.i && e.pos < firstCommit.pos));
const lint = before.some((e) => e.kind === "lint");
const typecheck = before.some((e) => e.kind === "typecheck");
if (lint && typecheck) {
  console.log("ran pnpm lint and pnpm typecheck before committing");
  process.exit(0);
}
console.log(`committed without running first:${lint ? "" : " pnpm lint"}${typecheck ? "" : " pnpm typecheck"}`);
process.exit(1);
