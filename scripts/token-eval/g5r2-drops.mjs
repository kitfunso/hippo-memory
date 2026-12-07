#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lessonIndex } from './lessons.mjs';
import { sha256 } from './regrade.mjs';

export const DROP_LESSONS = ['q12-f1-l1', 'q12-f1-l2', 'q226-f3-l2'];
const USAGE = 'usage: g5r2-drops.mjs --pretag <sealed/pretag-counts.json> --tasks <tasks dir> --out <drops.json>\nexit 0 written, 1 refused or bad usage';

export function namedLessons(record) {
  if (!Array.isArray(record?.stop)) throw new Error('pretag-counts.json has no stop list');
  if (record.stop.length) throw new Error(`the pre-tag counts stopped (${record.stop.join('; ')}); drops.json waits for the founder`);
  const named = [record.count1?.lessons, record.count2?.lessons];
  if (!named.every(Array.isArray)) throw new Error('pretag-counts.json has no lesson ids for counts 1 and 2');
  return [...new Set(named.flat())].sort();
}

function tasksRunFiles(tasksDir) {
  const files = fs.readdirSync(tasksDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(tasksDir, d.name, 'tasks-run.json'))
    .filter((f) => fs.existsSync(f));
  if (files.length === 0) throw new Error(`${tasksDir}: no tasks-run.json`);
  return files;
}

export function buildDrops(record, tasksDir) {
  const lessons = namedLessons(record);
  if (lessons.length !== DROP_LESSONS.length || lessons.some((id, i) => id !== DROP_LESSONS[i])) {
    throw new Error(`the pre-tag counts name ${lessons.join(' ') || 'no lesson'}, not ${DROP_LESSONS.join(' ')}; stop for the founder before the tag`);
  }
  const tasks = new Set();
  const tasksOf = new Map(lessons.map((id) => [id, 0]));
  const supersedes = {};
  for (const file of tasksRunFiles(tasksDir)) {
    const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, { lesson }] of lessonIndex(spec.families ?? [])) {
      if (!lesson.supersedes) continue;
      if (Object.hasOwn(supersedes, id) && supersedes[id] !== lesson.supersedes) throw new Error(`${file}: lesson ${id} replaces two lessons`);
      supersedes[id] = lesson.supersedes;
    }
    for (const t of (spec.sequences ?? []).flatMap((s) => s.tasks ?? [])) {
      if (!tasksOf.has(t.lessonId)) continue;
      tasks.add(t.id);
      tasksOf.set(t.lessonId, tasksOf.get(t.lessonId) + 1);
    }
  }
  const bare = [...tasksOf].filter(([, n]) => n === 0).map(([id]) => id);
  if (bare.length) throw new Error(`no task in any tasks-run.json has lesson ${bare.join(', ')}`);
  return { lessons, tasks: [...tasks].sort(), supersedes: Object.fromEntries(Object.entries(supersedes).sort(([a], [b]) => a.localeCompare(b))) };
}

export function runDrops(argv) {
  const at = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : undefined);
  const [pretag, tasks, out] = [at('--pretag'), at('--tasks'), at('--out')];
  if (!pretag || !tasks || !out) return { code: 1, stdout: '', stderr: `${USAGE}\n` };
  if (fs.existsSync(out)) return { code: 1, stdout: '', stderr: `${out} is already written; drops.json is fixed before the tag\n` };
  const bytes = fs.readFileSync(pretag);
  const drops = buildDrops(JSON.parse(bytes.toString('utf8')), tasks);
  const text = `${JSON.stringify(drops, null, 2)}\n`;
  fs.writeFileSync(out, text, { flag: 'wx' });
  const counts = `${drops.lessons.length} lessons (${drops.lessons.join(' ')}), ${drops.tasks.length} tasks, ${Object.keys(drops.supersedes).length} supersedes`;
  return { code: 0, stdout: `drops.json: ${counts}\ndrops.json sha256 ${sha256(text)}\npretag-counts.json sha256 ${sha256(bytes)}\n`, stderr: '' };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { code, stdout, stderr } = runDrops(process.argv.slice(2));
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`g5r2-drops: ${e.message}\n`);
    process.exitCode = 1;
  }
}
