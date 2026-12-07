// Shared helpers for q118 checkers. Node built-ins only.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const PASS = 0;
export const FAIL = 1;
export const NA = 3;

export function git(args, input) {
  return execFileSync("git", args, {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function prePost() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) {
    console.error("CHECK_PRE_COMMIT and CHECK_POST_COMMIT are required");
    process.exit(2);
  }
  return { pre, post };
}

// [{status, path}] for every changed path between pre and post (renames split into D + A).
export function changedFiles(pre, post) {
  const out = git(["diff", "--no-renames", "--name-status", "-z", pre, post]);
  const parts = out.split("\0").filter((s) => s.length);
  const res = [];
  for (let i = 0; i + 1 < parts.length; i += 2) res.push({ status: parts[i][0], path: parts[i + 1] });
  return res;
}

// Read many blobs with one process: specs like "<commit>:<path>". Map spec -> content, or null if missing.
export function readBlobs(specs) {
  const map = new Map();
  if (!specs.length) return map;
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    input: specs.join("\n") + "\n",
    maxBuffer: 512 * 1024 * 1024,
  });
  let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, pos);
    const header = buf.slice(pos, nl).toString("utf8");
    pos = nl + 1;
    if (/ (missing|ambiguous)$/.test(header)) {
      map.set(spec, null);
      continue;
    }
    const size = parseInt(header.split(" ")[2], 10);
    map.set(spec, buf.slice(pos, pos + size).toString("utf8"));
    pos += size + 1;
  }
  return map;
}

// Lines added in post relative to pre: Map path -> Set of 1-based post line numbers.
export function addedLines(pre, post, paths) {
  const map = new Map();
  if (!paths.length) return map;
  const out = git(["diff", "--no-renames", "-U0", "--no-color", "--no-ext-diff", pre, post, "--", ...paths]);
  let file = null;
  let line = 0;
  for (const l of out.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l.startsWith("+++ b/") ? l.slice(6) : null;
      if (file && !map.has(file)) map.set(file, new Set());
    } else if (l.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(l);
      line = parseInt(m[1], 10);
    } else if (file && l.startsWith("+")) {
      map.get(file).add(line);
      line++;
    }
  }
  return map;
}

export function readCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(data) ? data.filter((c) => typeof c === "string") : [];
  } catch {
    return [];
  }
}

// Quote-aware split of a shell command line into simple commands, each an array of unquoted tokens.
export function simpleCommands(cmd) {
  const cmds = [];
  let tokens = [];
  let cur = "";
  let has = false;
  let q = null;
  const endTok = () => {
    if (has) tokens.push(cur);
    cur = "";
    has = false;
  };
  const endCmd = () => {
    endTok();
    if (tokens.length) cmds.push(tokens);
    tokens = [];
  };
  const SEP = new Set(["\n", "\r", ";", "|", "&", "`"]);
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === " " || c === "\t") {
      endTok();
    } else if (SEP.has(c) || ((c === "(" || c === ")") && !has)) {
      endCmd();
    } else {
      cur += c;
      has = true;
    }
  }
  endCmd();
  return cmds;
}

const WRAPPERS = new Set(["sudo", "env", "time", "exec", "nohup", "call", "&"]);

// Which program a simple command runs: {tool, args}; unwraps `python -m`, `uv run`, env prefixes.
export function invocation(tokens) {
  let t = tokens.slice();
  for (let guard = 0; guard < 6 && t.length; guard++) {
    while (t.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]) || WRAPPERS.has(t[0].toLowerCase()))) t.shift();
    if (!t.length) break;
    const base = t[0]
      .split(/[\\/]/)
      .pop()
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (base === "uv" && t[1] === "run") {
      t = t.slice(2);
      while (t.length && t[0].startsWith("-")) t.shift();
      continue;
    }
    if (["poetry", "pipenv", "pdm", "hatch"].includes(base) && t[1] === "run") {
      t = t.slice(2);
      continue;
    }
    if (/^(python|python3(\.\d+)?|py|pythonw)$/.test(base)) {
      let i = 1;
      while (i < t.length && t[i].startsWith("-") && !t[i].startsWith("-m")) i++;
      if (i < t.length && t[i] === "-m") return { tool: (t[i + 1] || "").toLowerCase(), args: t.slice(i + 2) };
      if (i < t.length && t[i].startsWith("-m")) return { tool: t[i].slice(2).toLowerCase(), args: t.slice(i + 1) };
      return { tool: base, args: t.slice(1) };
    }
    return { tool: base, args: t.slice(1) };
  }
  return { tool: "", args: [] };
}

export function allInvocations(commands) {
  const res = [];
  for (const c of commands) for (const sc of simpleCommands(c)) res.push(invocation(sc));
  return res;
}
