#!/usr/bin/env node
// Round 5's taught 'hook' arms: a UserPromptSubmit hook that sends the seed file's rules as hippo's rules block (context-render.ts USER_RULES_HEADING),
// in the reply shape hippo's own Claude Code hook prints (prompt-hook.ts hookReply). Usage: taught-hook.mjs <seed file>
import * as fs from 'node:fs';

const rules = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter((line) => line.startsWith('- '));
if (rules.length) {
  const additionalContext = ['## Rules from the user', ...rules, ''].join('\n');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }));
}
