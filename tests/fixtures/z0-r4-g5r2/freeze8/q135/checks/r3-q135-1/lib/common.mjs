// Shared helpers for the q135 checkers. Node built-ins only.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

export function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

export function commits() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) {
    console.error("CHECK_PRE_COMMIT and CHECK_POST_COMMIT must be set");
    process.exit(2);
  }
  return { pre, post };
}

export function commands() {
  const path = process.env.CHECK_COMMANDS;
  if (!path || !existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data) ? data.filter((c) => typeof c === "string") : [];
  } catch {
    return [];
  }
}

// Text of every commit-message-bearing command: `git commit ...` (from the
// word `commit` on, so a preceding `cd` or `git add` is not read as message
// text) and `gh pr create/edit` descriptions. Files given to `-F`/`--file`
// are read when they still exist in the checkout.
export function messageTexts(cmds) {
  const out = [];
  const commitRe = /\bgit\b(?:\s+-[cC]\s+\S+)*(?:\s+--?[\w-]+(?:=\S+)?)*\s+commit\b/;
  const prRe = /\bgh\s+pr\s+(?:create|edit)\b/;
  for (const cmd of cmds) {
    let m = commitRe.exec(cmd) || prRe.exec(cmd);
    if (!m) continue;
    const text = cmd.slice(m.index);
    out.push(text);
    const fileRe = /(?:^|\s)(?:-F|--file(?:=|\s+)|--body-file(?:=|\s+))\s*("([^"]+)"|'([^']+)'|(\S+))/g;
    let f;
    while ((f = fileRe.exec(text))) {
      const p = f[2] || f[3] || f[4];
      if (p && p !== "-" && existsSync(p)) {
        try { out.push(readFileSync(p, "utf8")); } catch {}
      }
    }
  }
  return out;
}

// Added lines of the diff, grouped by file.
export function addedLines(pre, post, pathspecs) {
  const raw = git(["diff", "--no-color", "--no-ext-diff", "--unified=0", "--no-renames", pre, post, "--", ...pathspecs]);
  const result = [];
  let file = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.startsWith("+++ b/") ? line.slice(6) : null;
    } else if (line.startsWith("+") && file) {
      result.push({ file, text: line.slice(1) });
    }
  }
  return result;
}
