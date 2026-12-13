import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { cleanups } from './store-worker-server.js';

export function storeFileHashes(root: string): Record<string, string | null> {
  const names = ['hippo.db', 'hippo.db-wal', 'hippo.db-shm'];
  return Object.fromEntries(
    names.map((name) => {
      const file = join(root, name);
      return [name, existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null];
    }),
  );
}

export function ageSchema(root: string): void {
  const raw = new DatabaseSync(join(root, 'hippo.db'));
  try {
    raw.exec('PRAGMA user_version = 1');
  } finally {
    raw.close();
  }
}

const CHURN_SRC = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('CREATE TABLE IF NOT EXISTS churn (n INTEGER)');
process.stdout.write('churning\\n');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const until = Date.now() + Number(process.argv[2]);
while (Date.now() < until) {
  db.exec('BEGIN IMMEDIATE');
  db.exec('INSERT INTO churn VALUES (1)');
  pause(2);
  db.exec('COMMIT');
  pause(1);
}
db.close();
`;

export function churnWal(root: string, ms: number): Promise<void> {
  const child = spawn(process.execPath, ['--no-warnings', '-e', CHURN_SRC, join(root, 'hippo.db'), String(ms)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  cleanups.push(() => {
    if (child.exitCode === null) child.kill();
  });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('churning')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`the WAL writer exited early with ${code}`)));
  });
}
