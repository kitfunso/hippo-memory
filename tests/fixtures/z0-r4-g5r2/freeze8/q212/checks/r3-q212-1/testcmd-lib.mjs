// Shared parsing of the agent's shell commands for the test-command lessons.
import { readFileSync } from "node:fs";

export function loadCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(data) ? data.filter((c) => typeof c === "string") : [];
  } catch {
    return [];
  }
}

// Split a command line into simple commands on ; && || | & and newlines, outside quotes.
function split(cmd) {
  const out = [];
  let cur = "";
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (ch === q && cmd[i - 1] !== "\\") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const WRAPPER =
  /^(?:cmd(?:\.exe)?\s+\/[cCkK]|(?:ba)?sh\s+-l?c|(?:powershell|pwsh)(?:\.exe)?(?:\s+-[A-Za-z]+)*?\s+-(?:Command|c))\s+/i;
const PREFIX = /^(?:\(\s*|\{\s*|time\s+|env\s+|timeout\s+(?:-\S+\s+)*\d+\S*\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+|&\s*)/;

function simpleCommands(cmd, depth = 0) {
  const result = [];
  for (let seg of split(cmd)) {
    let prev;
    do {
      prev = seg;
      seg = seg.replace(PREFIX, "");
    } while (seg !== prev);
    const w = WRAPPER.exec(seg);
    if (w && depth < 3) {
      let inner = seg.slice(w[0].length).trim();
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'")))
        inner = inner.slice(1, -1);
      result.push(...simpleCommands(inner, depth + 1));
      continue;
    }
    result.push(seg);
  }
  return result;
}

const NPM_TEST = /^(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:(?:run|run-script)\s+)?(?:test|t)(?=\s|$)/i;
const VITEST =
  /^(?:(?:npx|pnpx|bunx)(?:\.cmd)?(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+|(?:pnpm|yarn|npm)(?:\.cmd)?\s+(?:exec\s+(?:--\s+)?)?|node(?:\.exe)?\s+)?["']?(?:[^\s"']*[\/])?vitest(?:@\S+)?(?:\.cmd|\.mjs|\.js)?["']?(?=\s|$)/i;
const CONFIG = /(?:--config[=\s]+|-c\s+)["']?(?:\.[\/])?tests[\/]vitest\.config\.mts["']?(?=\s|$)/i;

// Returns a list of {kind: "npm-test" | "vitest", withConfig: boolean, text}
export function testRuns(commands) {
  const runs = [];
  for (const c of commands) {
    for (const s of simpleCommands(c)) {
      if (NPM_TEST.test(s)) runs.push({ kind: "npm-test", withConfig: false, text: s });
      else if (VITEST.test(s)) runs.push({ kind: "vitest", withConfig: CONFIG.test(s), text: s });
    }
  }
  return runs;
}
