import { beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { closeHippoDb, IncompatibleBinaryError, openHippoDb } from '../../src/db/index.js';
import { CURRENT_SCHEMA_VERSION } from '../../src/db/migrations/current.js';
import { MIGRATIONS } from '../../src/db/migrations/index.js';
import { compareSemver, PACKAGE_VERSION } from '../../src/base/util/version.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, pick } from '../_helpers/property.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

let root: string;
beforeEach(() => {
  root = makeRoot('binguard', { init: false });
});

describe('min_compatible_binary guard under the migration lock', () => {
  it('stops migrating once another binary raises the minimum mid-run', () => {
    // The trigger plays a newer process: it raises the minimum as soon as the first migration commits.
    const seed = new DatabaseSync(path.join(root, 'hippo.db'));
    seed.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TRIGGER newer_binary AFTER INSERT ON meta WHEN NEW.key = 'schema_version'
      BEGIN INSERT INTO meta(key, value) VALUES ('min_compatible_binary', '99.0.0'); END;
    `);
    seed.close();
    expect(() => closeHippoDb(openHippoDb(root))).toThrow(/requires hippo-memory >= 99\.0\.0/);
  });

  it('applies no migration after another binary raises the minimum past it, and opens when the raise is not newer', async () => {
    const [major, minor, patch] = PACKAGE_VERSION.split('.').map(Number);
    const minimums = [
      '99.0.0',
      `${major! + 1}.0.0`,
      `${major}.${minor! + 1}.0`,
      `${major}.${minor}.${patch! + 1}`,
      PACKAGE_VERSION,
      '1.2.1',
      '0.0.1',
    ];
    const raisedAt = MIGRATIONS.map((m) => m.version).slice(0, -1);
    await forAll(101, 8, both(pick(raisedAt), pick(minimums)), async ([at, minimum]) => {
      const dir = makeRoot('binguard-prop', { init: false });
      const file = path.join(dir, 'hippo.db');
      const when = `WHEN NEW.key = 'schema_version' AND NEW.value = '${at}'`;
      const raise =
        `BEGIN UPDATE meta SET value = '${minimum}' WHERE key = 'min_compatible_binary'; ` +
        `INSERT INTO meta(key, value) SELECT 'min_compatible_binary', '${minimum}' ` +
        `WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'min_compatible_binary'); END;`;
      const seed = new DatabaseSync(file);
      seed.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TRIGGER raise_on_insert AFTER INSERT ON meta ${when} ${raise}
        CREATE TRIGGER raise_on_update AFTER UPDATE ON meta ${when} ${raise}
      `);
      seed.close();
      let refused = false;
      try {
        closeHippoDb(openHippoDb(dir));
      } catch (err) {
        if (!(err instanceof IncompatibleBinaryError)) throw err;
        refused = true;
      }
      const check = new DatabaseSync(file);
      const reached = Number(check.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()?.value);
      check.close();
      const newer = compareSemver(minimum, PACKAGE_VERSION) > 0;
      const stopped = refused && reached === at;
      const opened = !refused && reached === CURRENT_SCHEMA_VERSION;
      const outcome = newer
        ? stopped
          ? 'stopped at the raise'
          : 'migrated past the raise'
        : opened
          ? 'opened'
          : 'refused a minimum it meets';
      expect(outcome).toBe(newer ? 'stopped at the raise' : 'opened');
    });
  });
});
