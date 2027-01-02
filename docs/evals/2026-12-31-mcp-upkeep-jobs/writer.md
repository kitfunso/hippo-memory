# Write 12 everyday jobs
You write the jobs for a test. Work only from this page and from your own idea of how people talk. Open no other file, no folder and no web page.

## What the thing is
A person works with an AI agent. The agent keeps the person's notes in a memory called hippo. The agent can use hippo's tools and nothing else: no shell, no files. Nobody answers when it asks back.
- A note is a short text: a fact, a decision, a lesson, a name, a number. Hippo knows for each note when it was saved, where it came from, to which project it belongs, how often it was used, and how strong it is.
- A note fades when nobody uses it. The time in which it loses half its strength is a number of days, and it can differ from note to note. A pinned note never goes away by itself.
- A clean-up takes faded notes out of the active memory, joins near copies and removes junk. It can also only say what it would do.
- A fact can change. Then a new note takes the place of the old one: the old one stays on record, and a search no longer shows it. A note can also be deleted for good.

## What to write
12 jobs that a normal person could ask on a normal day, in that person's own words. Each is one to three sentences. No name of a tool, no word like "database" or "query".
- At least two jobs about each of these: delete something, a fact that changed, look up what is on record about a note, tidy up.
- At least three jobs need two steps, or must leave something alone that looks much like the thing meant.
- Each job has one right end that can be seen in the stored notes alone. When the person asks a question, the job also asks the agent to save the answer as a new note in a fixed form that you give, because nobody reads what the agent says.
- Only made-up people, firms and places. No real person, no password, no health matter.

## How to write each job
- `id`: J1 to J12.
- `says`: the person's words.
- `store`: every note that is there at the start, six to twelve of them, with the ones that look alike. For each note: a short name, the text, the project, the age in days, the days to half strength, pinned or not, how often it was used, how many days ago it was last used, and where it came from. A note that a clean-up should take is years old, was never used again, and has a short time to half strength.
- `right`: what must be true of the stored notes at the end, note by note.
- `may_go`: the notes that the person asked to remove or replace. Every other note must still be there at the end with its words.

Answer with one JSON list of the 12 jobs and nothing else.
