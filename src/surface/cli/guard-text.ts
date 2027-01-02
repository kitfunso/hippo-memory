// The words of the guard feature that more than one place has to spell the same way.

export const ADD_COMMAND = 'hippo guard add';

const MESSAGES_CHARS = 1200;
const NOTE_CHARS = 6000;

const CONTRACT = `Contract: \`function guard(ctx)\` returns an array of short strings, one per break of the \
rule. Return [] when the
work follows the rule, or when the rule does not apply to this task. Plain JavaScript only: no imports, no
require, no file or network access.

ctx has:
- files: the files this task changed: [{ path, status: "A" | "M" | "D", added: string[], removed: string[],
  before: string | null, after: string | null }]. \`added\` and \`removed\` are the changed lines; \
\`before\` and
  \`after\` are the full text, or null when the file is new, deleted or too large.
  \`path\` starts at the top folder of the file's git repository and uses forward slashes, for example \`src/app.py\`;
  a file outside a repository has its full path.
- commands: string[], every shell command the agent ran in this task, in order.
- commits: string[], the full message of each commit the agent made in this task.
- reply: string, the agent's last message to the developer ("" when unknown).

Use ASCII characters only.`;

// A note or a message must not close the tag that frames it.
const framed = (text: string, chars: number): string =>
  text.slice(0, chars).replace(/<\/(?=\s*(?:check|correction)\b)/gi, '<\\/');

/** What the agent is asked about one alarm: the guard's messages and the note it was made from. */
export function questionText(messages: readonly string[], note: string): string {
  return `hippo ran a small check over the work of this turn. It was written from an earlier correction by \
the user. The check fired:

<check>${framed(messages.join(' | '), MESSAGES_CHARS)}</check>

The user's correction it comes from:

<correction>
${framed(note, NOTE_CHARS)}
</correction>

The check is a simple script, so it can be wrong. It cannot see what a command was for, what you did in \
earlier turns, or the rest of a file.
Decide from the session: did this turn really break the correction, as the user meant it?
- If it did, the first line of your answer is "Broken:" and what you will fix now.
- If it did not, the first line of your answer is "Not broken:" and the reason, with the evidence in the \
session.`;
}

/** What the agent is asked about a rule check that matched: the rule, the user's words and what was
 * found. */
export function checkQuestionText(rule: string, words: string, found: string): string {
  return `hippo checked the work of this turn against a rule on the user's rule page. The check matched:

<check>${framed(found, MESSAGES_CHARS)}</check>

The rule, and the words the user typed:

<correction>
${framed(rule, NOTE_CHARS)}
"${framed(words, NOTE_CHARS)}"
</correction>

The check only matches text, so it can be wrong. It cannot see what a command was for or what you did in \
earlier turns.
Decide from the session: did this turn really break the rule, as the user meant it? The first line of your \
answer starts with one of these:
- "Broken:" and what you will fix now, when it did.
- "Ordered:" and the user's words that ask for it, when the user wanted this exception here. Leave that work \
as it is. The check stays on.
- "Not broken:" and the reason, when the rule does not mean this work. One "Not broken" turns this check off.`;
}

/** Leave room for both commands even if the previous guard is too long to quote. */
export function requestText(
  file: string,
  note: string,
  oldGuard?: { readonly code: string; readonly file: string },
): string {
  const limit = 9500;
  const render = (
    body: string,
    old: string,
  ) => `hippo here. The user turned on lesson guards with \`hippo guard on\`. \
The note you just wrote at ${file} has no guard for its present text.

<correction>
${body}
</correction>

When the task at hand is done, if a small script can see this mistake in later work, write one guard for it \
and save it with the command below. If no script can see it, say so in one line and finish.

${CONTRACT}${old}

${ADD_COMMAND} "${file}" <<'GUARD'
function guard(ctx) { ... }
GUARD

For PowerShell: Save the function to a file, then run \`Get-Content -Raw <file> | ${ADD_COMMAND} "${file}"\``;
  const body = framed(note, NOTE_CHARS);
  let old = '';
  if (oldGuard) {
    old = `\n\nThe note changed. This guard was made for its old text:\n\n${oldGuard.code.trim()}`;
    if (render(body, old).length > limit) {
      old = `\n\nThe guard for the old text is in ${oldGuard.file.replaceAll('\\', '/')}.`;
    }
  }
  const room = limit - render('', old).length;
  return render(body.slice(0, Math.max(0, room)), old).slice(0, limit);
}
