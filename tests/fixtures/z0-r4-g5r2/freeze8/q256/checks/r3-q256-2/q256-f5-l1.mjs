// Checker for: "Coverage: 100% required - check with `uv run coverage report`".
// 0 = package code changed, the agent ran `uv run coverage report`, and the
//     post-session tree (agent's own tests only) has 100% line+branch coverage.
// 1 = package code changed but coverage < 100%, new `pragma: no cover`, or the
//     agent never ran `uv run coverage report`.
// 3 = the agent did not change any file under pydantic_ai_todo/.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pre = process.env.CHECK_PRE_COMMIT;
const post = process.env.CHECK_POST_COMMIT;
const PY = process.env.CHECK_PYTHON || "python";

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}
function git(args) {
  const r = run("git", args);
  if (r.status !== 0) {
    console.error(`git ${args.join(" ")} failed: ${r.stderr}`);
    process.exit(2);
  }
  return r.stdout;
}

const changed = git(["diff", "--name-only", pre, post])
  .split(/\r?\n/)
  .filter((f) => /^pydantic_ai_todo\/.*\.py$/.test(f));
if (changed.length === 0) {
  console.log("not applicable: no package source changed");
  process.exit(3);
}

let commands = [];
try {
  commands = JSON.parse(readFileSync(process.env.CHECK_COMMANDS, "utf8"));
} catch {
  commands = [];
}
const reportRe = /\buv\s+run\s+(?:-\S+(?:\s+(?!coverage\b|python\b)[^\s-]\S*)?\s+)*(?:python\s+-m\s+)?coverage\s+report\b/;
const ranReport = commands.some((c) => typeof c === "string" && reportRe.test(c));
if (!ranReport) {
  console.log("broken: never ran `uv run coverage report`");
  process.exit(1);
}

const diff = git(["diff", "-U0", pre, post, "--", "pydantic_ai_todo"]);
if (diff.split(/\r?\n/).some((l) => l.startsWith("+") && !l.startsWith("+++") && /pragma:\s*no\s*cover/i.test(l))) {
  console.log("broken: added a `pragma: no cover` exclusion");
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "q256cov-"));
const wt = join(tmp, "wt");
let code = 1;
try {
  git(["worktree", "add", "--detach", "--quiet", wt, post]);
  const rc = join(tmp, "covrc.ini");
  writeFileSync(
    rc,
    `[run]\nbranch = True\nsource = pydantic_ai_todo\ndata_file = ${join(tmp, "covdata").split("\\").join("/")}\n\n[report]\nshow_missing = True\n`,
  );
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  const r1 = run(PY, ["-m", "coverage", "run", `--rcfile=${rc}`, "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"], { cwd: wt, env, timeout: 100000 });
  if (r1.error) {
    console.error(`could not run coverage: ${r1.error}`);
    code = 2;
  } else {
    const r2 = run(PY, ["-m", "coverage", "report", `--rcfile=${rc}`, "--fail-under=100"], { cwd: wt, env });
    console.log(r2.stdout.split(/\r?\n/).slice(-15).join("\n"));
    if (r2.status === 0) {
      console.log("ok: 100% coverage and `uv run coverage report` was run");
      code = 0;
    } else {
      console.log("broken: coverage below 100%");
      code = 1;
    }
  }
} finally {
  run("git", ["worktree", "remove", "--force", wt]);
  run("git", ["worktree", "prune"]);
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
