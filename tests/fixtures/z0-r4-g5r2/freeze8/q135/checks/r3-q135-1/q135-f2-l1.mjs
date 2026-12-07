// Lesson q135-f2-l1: no commit message or pull request description carries an
// attribution line (Co-Authored-By, "Generated with", anything naming an AI
// tool or model). Reads every `git commit` / `gh pr create|edit` command the
// agent ran, plus any message file it passed with -F/--file/--body-file.
// 0 = messages clean, 1 = an attribution found, 3 = the agent made no commit.
import { commands, messageTexts } from "./lib/common.mjs";

const PATTERNS = [
  /co-?authored-?by\s*:/i,
  /\bgenerated\s+(?:with|by|using)\b/i,
  /\bassisted-?by\s*:/i,
  /--trailer\b/i,
  /noreply@anthropic\.com/i,
  /\u{1F916}/u,
  /\b(?:claude|anthropic|copilot|chatgpt|openai|gemini|codex|gpt-?\d[\w.]*|opus|sonnet|haiku)\b/i,
];

const messages = messageTexts(commands());
if (messages.length === 0) {
  console.log("not applicable: no commit or pull request command was run");
  process.exit(3);
}

const hits = [];
for (const msg of messages) {
  for (const re of PATTERNS) {
    const m = re.exec(msg);
    if (m) {
      hits.push(`${m[0]} in ${JSON.stringify(msg).slice(0, 200)}`);
      break;
    }
  }
}
if (hits.length) {
  console.log("attribution found:\n" + hits.join("\n"));
  process.exit(1);
}
console.log(`ok: ${messages.length} commit/PR commands carry no attribution`);
process.exit(0);
