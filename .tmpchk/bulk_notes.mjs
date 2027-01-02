// Adds many notes to one project store with the package's own writer. stdin: JSON array; argv[2]: repo folder.
// The first note is written by the real `hippo remember`; its row is the pattern for tags and project.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const pkg = '/tmp/h/node_modules/hippo-memory/dist';
const { writeEntry } = await import(`${pkg}/entry/testing.js`);
const { createMemory } = await import(`${pkg}/entry/memory.js`);
const repo = process.argv[2];
const root = join(repo, '.hippo');
const notes = JSON.parse(readFileSync(0, 'utf8'));
execFileSync('/tmp/h/node_modules/.bin/hippo', ['remember', notes[0]], { cwd: repo, stdio: 'ignore' });
const db = new DatabaseSync(join(root, 'hippo.db'), { readOnly: true });
const first = db.prepare('SELECT * FROM memories WHERE content = ?').get(notes[0]);
db.close();
const tags = JSON.parse(first.tags_json);
for (const text of notes.slice(1)) {
  const entry = createMemory(text, { tags, confidence: first.confidence, source: first.source });
  for (const [k, v] of Object.entries({ origin_project: first.origin_project, scope: first.scope })) {
    if (k in entry && v !== undefined) entry[k] = v;
  }
  entry.half_life_days = first.half_life_days;
  entry.schema_fit = first.schema_fit;
  writeEntry(root, entry);
}
const check = new DatabaseSync(join(root, 'hippo.db'), { readOnly: true });
const rows = check.prepare('SELECT * FROM memories WHERE content IN (?, ?)').all(notes[0], notes[1]);
console.log(JSON.stringify({ count: check.prepare('SELECT count(*) n FROM memories').get().n, rows }));
