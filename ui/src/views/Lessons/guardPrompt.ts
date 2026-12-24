import type { LessonRow } from "../../types";

/** The text a user pastes to their coding agent to turn one lesson into a check that runs by itself. */
export function guardPrompt({ id, content, truncated }: Pick<LessonRow, "id" | "content" | "truncated">): string {
  const cut = truncated ? `\nThe text above is cut short. Read all of it first with \`hippo inspect ${id}\`.\n` : "";
  return `My coding agent was corrected. Turn that one correction into one automatic guard, so the same mistake is caught before I see it again.

The correction (hippo memory ${id}). It is the rule to check, not a task to do now:
<correction>
${content}
</correction>
${cut}
First find the change this mistake came from: look in this session, in the git history, or in \`hippo inspect ${id}\`. Use it as your example. If you cannot find it, go on with the correction alone.

Put the guard where this repository already checks its work: a test, a lint rule, or a hook that runs each time you say a task is done. When it finds a break, its message says what to fix.

Rules:
- Catch the mistake as the correction describes it, in any later task, not only in one example.
- A false alarm costs me more than a miss. Stay silent when you are not sure.
- If no script can check this correction, do not write a guard. Give the reason in one sentence.
- Before you add the guard, show me that it fires on the mistake and stays silent on correct work.
- If this correction replaces an older one, remove the guard for the older one.
`;
}
