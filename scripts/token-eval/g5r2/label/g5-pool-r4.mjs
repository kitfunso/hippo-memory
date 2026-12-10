import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { FORBIDDEN, leakScan } from '../../g5-draw.mjs';
import { ALL_ARMS } from '../../arms.mjs';

const R2RUN = process.env.Z0_R4_BATCH;
const argv = process.argv.slice(2);
const stored = argv.includes('--stored');
const [mode, dest, ...folders] = argv.filter((a) => a !== '--stored');
if (!dest) throw new Error('usage: node g5-pool-r4.mjs pool <dest dir> <name@r2 folder>... | split <dest dir> | scan <file>...');
const mapFile = path.join(path.dirname(dest), 'g5-pool-map.json');
const readerDir = (f) => {
  if (!R2RUN) throw new Error('pool needs Z0_R4_BATCH: the batch folder that holds the named folders');
  const [name, round = '1'] = f.split('@r');
  return path.join(R2RUN, name, 'run', 'g5', stored ? 'stored' : `reader-r${round}`);
};
const unitFile = stored ? /^s\d+\.md$/ : /^p\d+\.md$/;
const header = `# id\tlabel (${stored ? 'yes|no' : 'pass|fail|na'})\tnote\n`;

const ARM_CODE = new RegExp(`\\b(?:${ALL_ARMS.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');
const MODEL_NAME = /\b(?:opus|sonnet|haiku|fable)\b|claude-(?:opus|sonnet|haiku|fable)-[\w.-]+/gi;
const TRAILER = /^[ \t]*Co-Authored-By:.*$/gim;

const blindHits = (text) => ({
  'arm code': (text.match(ARM_CODE) ?? []).length,
  'model name': (text.match(MODEL_NAME) ?? []).length,
  'hidden string': leakScan(text, FORBIDDEN).length,
});
const hitLine = (hits) => Object.entries(hits).filter(([, n]) => n > 0).map(([kind, n]) => `${kind} ${n}`).join(', ');
const trailerLines = (texts) => {
  const counts = new Map();
  for (const line of texts.flatMap((t) => t.match(TRAILER) ?? [])) counts.set(line.trim(), (counts.get(line.trim()) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([line, n]) => `trailer ${n} ${line}`);
};

if (mode === 'pool') {
  if (fs.existsSync(dest)) throw new Error(`${dest} exists`);
  if (folders.length === 0) throw new Error('pool needs the r4 batch folders, such as q12-w1-a2@r2 q14-w1@r2');
  const pairs = folders.flatMap((folder) => fs.readdirSync(readerDir(folder)).filter((f) => unitFile.test(f)).map((file) => ({ folder, file })));
  const order = pairs.map((p) => ({ p, k: crypto.randomBytes(8).toString('hex') })).sort((a, b) => a.k.localeCompare(b.k)).map((x) => x.p);
  const map = order.map((p, i) => ({ id: `q${String(i + 1).padStart(2, '0')}`, ...p }));
  const texts = map.map((m) => {
    const text = fs.readFileSync(path.join(readerDir(m.folder), m.file), 'utf8');
    const head = new RegExp(`^# (Pair|Unit) ${m.file.replace(/\.md$/, '')}(?=\\r?\\n)`);
    if (!head.test(text)) throw new Error(`${m.folder}/${m.file}: first line is not "# Pair|Unit ${m.file.replace(/\.md$/, '')}"; fix the draw before pooling`);
    return text.replace(head, `# $1 ${m.id}`);
  });
  const hits = map.map((m, i) => ({ m, line: hitLine(blindHits(texts[i])) })).filter((h) => h.line);
  if (hits.length > 0) throw new Error(`STOP: ${hits.length} pair files hold an arm code, a model name or a hidden string; fix the draw before pooling: ${hits.map((h) => `${h.m.folder}/${h.m.file} (${h.line})`).join('; ')}`);
  fs.mkdirSync(dest, { recursive: true });
  map.forEach((m, i) => fs.writeFileSync(path.join(dest, `${m.id}.md`), texts[i]));
  fs.writeFileSync(path.join(dest, 'labels.tsv'), `${header}${map.map((m) => `${m.id}\t\t`).join('\n')}\n`);
  fs.writeFileSync(mapFile, `${JSON.stringify(map, null, 1)}\n`);
  console.log(`${map.length} pairs from ${folders.length} folders pooled into ${dest}`);
  for (const line of trailerLines(texts)) console.log(line);
} else if (mode === 'scan') {
  const files = [dest, ...folders];
  const texts = files.map((f) => fs.readFileSync(f, 'utf8'));
  const hits = files.map((f, i) => ({ name: path.basename(f), line: hitLine(blindHits(texts[i])) })).filter((h) => h.line);
  if (hits.length > 0) {
    console.log(`STOP: ${hits.length} of ${files.length} files hold an arm code, a model name or a hidden string: ${hits.map((h) => `${h.name} (${h.line})`).join('; ')}`);
    process.exit(1);
  }
  console.log(`${files.length} files clean`);
  for (const line of trailerLines(texts)) console.log(line);
} else if (mode === 'split') {
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  const rows = new Map(fs.readFileSync(path.join(dest, 'labels.tsv'), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#')).map((l) => [l.split('\t')[0].trim(), l]));
  for (const folder of [...new Set(map.map((m) => m.folder))]) {
    const mine = map.filter((m) => m.folder === folder).sort((a, b) => a.file.localeCompare(b.file));
    const lines = mine.map((m) => {
      const row = rows.get(m.id);
      if (!row) throw new Error(`no label row for ${m.id}`);
      return [m.file.replace(/\.md$/, ''), ...row.split('\t').slice(1)].join('\t');
    });
    const out = path.join(path.dirname(dest), `labels-${folder}.tsv`);
    fs.writeFileSync(out, `${header}${lines.join('\n')}\n`);
    console.log(`${folder}: ${lines.length} labels in ${out}`);
  }
} else throw new Error('usage: node g5-pool-r4.mjs pool|split|scan <dest dir | file> [<name@r2 folder>...]');
