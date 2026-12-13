import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { closeHippoDb } from '../../src/db/index.js';
import { openHippoDb, openHippoDbReadOnly } from '../../src/db/open.js';
import { createMemory } from './default-half-life-memory.js';
import { makeRoot } from './make-root.js';

export function legacyStore(label: string, remoteId: string) {
  const project = join(makeRoot(label, { init: false }), 'proj');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, '.git', 'config'), `[remote "origin"]\n\turl = https://${remoteId}\n`);
  const root = join(project, '.hippo');
  mkdirSync(join(root, 'episodic'), { recursive: true });
  const row = createMemory('a markdown row written before the store had a database');
  writeFileSync(join(root, 'episodic', `${row.id}.md`), serializeEntry(row));
  closeHippoDb(openHippoDb(root));
  return { root, id: row.id };
}

export function savedOrigins(root: string): (string | null)[] {
  const db = openHippoDbReadOnly(root);
  try {
    const rows = db.prepare('SELECT origin_project FROM memories').all() as Array<{
      origin_project: string | null;
    }>;
    return rows.map((row) => row.origin_project);
  } finally {
    closeHippoDb(db);
  }
}
