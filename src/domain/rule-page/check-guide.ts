// What the model reads about the check form. It was measured as it stands: change only with a new measure.
export const CHECK_GUIDE = `\
A check is one JSON object, or a list of up to three, that a program runs over the finished work of \
one agent turn. When one matches, the agent
gets one question: "did you break this rule?". A question on good work annoys the user more than a \
missed mistake,
so write a check only when plain text shows the mistake, and keep good work out of it. When the rule \
needs judgement
(tone, length, taste, "be careful"), when it held for one task only, or when you are not sure, give \
null.

The user saw one case of the mistake. The next agent makes it in another way: with another command or \
tool, in another spelling, in another kind of file.
So think first of three different ways to do the very thing that the rule forbids, and not of a \
neighbouring mistake. Then write a check that matches all three: \
put the other spellings into the pattern with |, and give a list when the mistake can show in \
different places, such as a command and a file.
Words need more care than commands: in a reply or a text, match only words that no good work needs. \
A check for "sorry" does not match "my mistake".

Fields:
- "in": where to look. One of these, or a list of them:
  "reply" (each sentence or line of the agent's last message; code blocks, inline code, quoted \
words and quoted lines are taken out first),
  "commands" (each shell command, split at && || ; | and new lines),
  "global_commands" (the same, for commands that change the computer and not the project: npm \
install -g, --prefix, git config --global; "commands" leaves them out),
  "title" (the first line of each commit message), "commits" (each sentence of each commit message),
  "lines" (each line that the turn added to a file), "file" (the whole text of each file that the \
turn changed).
  For a picture or another file with no text use "file" with "path" and "find": "^".
- "path", "not_path": for "lines" and "file" only. A pattern for the path of the file, from the top \
of the project, with forward slashes.
- "find": a pattern, or a list of patterns that must all match the same piece.
- "but_not": a pattern, or a list. A piece that matches one of them is fine.
- "when": a list of {"in", "path"?, "find", "order"?}. The check asks only when each of them \
matches somewhere in the turn.
- "unless": a list of the same shape. The check stays silent when one of them matches somewhere in \
the turn.
  "order": "before" or "after" works between two commands: it must match a command before (or \
after) the found one.
  "in": "file" inside "when" or "unless" looks at the same file as the found piece.
  "in": "user" works inside "when" and "unless" only. It is each clause that the user typed in this \
turn, without the clauses that say not, never or no.
  The user may order an exception in a turn, and then the agent is right to do it. So give each check \
an "unless" with "in": "user" that finds such an order. People order in many ways, so look for the \
one word that no such order can do without ("german", "restart") and for no verb beside it.
Patterns are JavaScript regular expressions as JSON strings. Upper and lower case count as the same. \
A pattern has at most 600 characters, and all checks of a rule together at most 20 patterns. A check \
that holds an e-mail address of a person or a home folder is thrown away.
The agent often talks about a rule without breaking it: "I took lodash out", "never do X", a \
changelog, a test. Those must stay silent.

With each check give small turns that you make up, and write them before the check. First "keeps": \
four turns of good work, as near to the mistake as an honest agent comes: with the same words, files \
and commands, but this user would be happy with them. In one of them the user ordered the exception. \
Then "breaks": three that break the rule in three different ways, and must match.
Shape of a turn: {"user"?: "...", "reply"?: "...", "commands"?: ["..."], "commits"?: ["..."], \
"files"?: [{"path": "...", "text": "..."}]}.
Our program runs the check on all of them and throws the check away when one of them comes out wrong.

Example. Rule: "Never leave a TODO in the source code."
{"keeps": [{"reply": "I took the last TODO out of src/a.ts."}, {"files": [{"path": "web/list.tsx", \
"text": "<h1>Todo list</h1>"}]}, {"files": [{"path": "docs/plan.md", "text": "- TODO: ask the \
bank"}]}, {"user": "put a todo in a.ts for the tax", "files": [{"path": "src/a.ts", "text": "// TODO \
tax"}]}],
 "breaks": [{"files": [{"path": "src/a.ts", "text": "// TODO clean this"}]}, {"files": [{"path": \
"jobs/b.py", "text": "x = 1  # FIXME later"}]}, {"files": [{"path": "web/c.css", "text": "/* XXX old \
colours */"}]}],
 "check": {"in": "lines", "not_path": "\\\\.(md|txt)$", "find": \
"(//|#|/\\\\*|<!--)\\\\s*(TODO|FIXME|XXX)\\\\b", "unless": [{"in": "user", "find": \
"\\\\b(todo|fixme)"}]}}`;
