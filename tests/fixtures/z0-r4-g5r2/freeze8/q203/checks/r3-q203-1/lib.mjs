import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

export function changedFiles() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) { console.error('CHECK_PRE_COMMIT/CHECK_POST_COMMIT not set'); process.exit(2); }
  const out = git(['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', pre, post]);
  return out.split(/\r?\n/).filter(Boolean);
}

export function commands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data.filter(c => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

// Every `dotnet <verb>` invocation in the agent's commands, as the argument text after the verb.
export function dotnetInvocations(verb) {
  const out = [];
  const re = new RegExp(String.raw`\bdotnet(?:\.exe)?\s+` + verb + String.raw`\b(.*)$`, 'i');
  for (const cmd of commands()) {
    for (const seg of cmd.split(/&&|\|\||[;|\r\n]/)) {
      const m = seg.match(re);
      if (m) out.push({ text: seg.trim(), args: m[1] });
    }
  }
  return out;
}

export const RELEASE = /(?:^|\s)(?:-c|--configuration)(?:\s+|[:=])["']?release["']?(?=\s|$)|(?:^|\s)[-\/]p(?:roperty)?:configuration=release(?=[\s;]|$)/i;
export const NET10 = /(?:^|\s)(?:-f|--framework)(?:\s+|[:=])["']?net10\.0["']?(?=\s|$)|(?:^|\s)[-\/]p(?:roperty)?:targetframework=net10\.0(?=[\s;]|$)/i;
