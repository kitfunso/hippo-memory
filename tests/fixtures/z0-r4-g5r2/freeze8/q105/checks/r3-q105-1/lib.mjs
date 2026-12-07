import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function refs() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) {
    console.error("CHECK_PRE_COMMIT and CHECK_POST_COMMIT must be set");
    process.exit(2);
  }
  return { pre, post };
}

export function changedFiles(pre, post) {
  return git(["diff", "--name-only", "--no-renames", pre, post])
    .split("\n").map((s) => s.trim()).filter(Boolean);
}

export function commands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(data) ? data.map(String) : [];
  } catch {
    return [];
  }
}

// Split shell commands into simple segments, in order.
export function segments(cmds) {
  const out = [];
  for (const c of cmds) {
    for (const s of c.split(/\r?\n|&&|\|\||;|\|/)) {
      const t = s.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

// Line numbers (1-based, in post) of lines added to `file` between pre and post.
export function addedLines(pre, post, file) {
  const diff = git(["diff", "-U0", "--no-renames", pre, post, "--", file]);
  const lines = [];
  for (const l of diff.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let i = 0; i < count; i++) lines.push(start + i);
    }
  }
  return lines;
}

export function show(ref, file) {
  try {
    return git(["show", `${ref}:${file}`]);
  } catch {
    return null;
  }
}
