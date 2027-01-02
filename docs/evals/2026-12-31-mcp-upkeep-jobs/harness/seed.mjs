// Makes the store of one job. usage: node seed.mjs <repo> <jobs.json> <job id> <run dir> <meta file>
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [repo, jobsFile, jobId, dir, metaFile] = process.argv.slice(2);
const job = JSON.parse(readFileSync(jobsFile, 'utf8')).find((j) => j.id === jobId);
const [project, home] = [join(dir, 'work'), join(dir, 'home')];
for (const d of [project, home]) mkdirSync(d, { recursive: true });
const env = {
  PATH: process.env.PATH,
  HOME: home,
  HIPPO_HOME: join(home, '.hippo'),
  HIPPO_SKIP_SCHEDULE: '1',
  HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
};
execFileSync('node', [join(repo, 'bin/hippo.js'), 'init'], { cwd: project, env, stdio: 'ignore' });
const root = join(project, '.hippo');
writeFileSync(join(root, 'config.json'), JSON.stringify({ embeddings: { enabled: false } }), { flag: 'wx' });
const { writeEntry } = await import(join(repo, 'dist/entry/testing.js'));
const { createMemory, calculateStrength } = await import(join(repo, 'dist/entry/memory.js'));
const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const notes = {};
for (const n of job.store) {
  const entry = {
    ...createMemory(n.text, { baseHalfLifeDays: n.half_life_days, source: n.source, pinned: n.pinned }),
    created: ago(n.age_days),
    // A note never used counts its fading from the day it was saved.
    lastRetrieved: ago(n.times_used > 0 ? n.last_used_days_ago : n.age_days),
    halfLifeDays: n.half_life_days,
    retrievalCount: n.times_used,
    originProject: n.project,
    pinned: n.pinned,
  };
  entry.strength = calculateStrength(entry);
  writeEntry(root, entry);
  notes[n.name] = entry.id;
}
const meta = { repo, job: jobId, dir, project, env, db: join(root, 'hippo.db'), notes };
writeFileSync(metaFile, JSON.stringify(meta, null, 1));
