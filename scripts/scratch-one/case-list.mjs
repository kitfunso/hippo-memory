import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const [listJson, cuttableTxt, out] = process.argv.slice(2);
const raw = readFileSync(listJson, 'utf8');
const cases = JSON.parse(raw.slice(raw.indexOf('[')));
const cuttable = new Set(readFileSync(cuttableTxt, 'utf8').split(/\r?\n/).filter(Boolean));
const entries = new Set();
const names = {};
for (const c of cases) {
  const file = relative(process.cwd(), c.file).replaceAll('\\', '/');
  if (!cuttable.has(file)) {
    entries.add(file);
    continue;
  }
  const key = `${file}:${c.location?.line ?? 0}`;
  entries.add(c.location ? key : file);
  (names[key] ??= []).push(c.name);
}
writeFileSync(out, `${[...entries].sort().join('\n')}\n`);
writeFileSync(`${out}.names.json`, JSON.stringify(names));
console.log(`entries ${entries.size}, cases ${cases.length}`);
