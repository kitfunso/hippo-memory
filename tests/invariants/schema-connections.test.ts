import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PROTECTED_ROWS } from '../../src/base/memory/memory-audit.js';
import { Layer } from '../../src/base/memory/entry.js';
import { closeHippoDb, openHippoDb, openHippoDbReadOnly, type DatabaseSyncLike } from '../../src/db/index.js';
import { storeFilesOf } from '../../src/store/sqlite/runtime/handles.js';
import {
  CONNECTION_ROLES,
  connectionSites,
  connectionSitesIn,
  constraintSwitches,
  roleProblem,
  statementsInSource,
  switchesIn,
} from '../_helpers/connection-census.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { openStoreAt } from '../_helpers/make-root.js';
import { repairQualityOnce, writeEntry } from '../_helpers/root-forms.js';
import { attempt, storesOfEveryKind } from '../_helpers/schema-stores.js';

const stores = storesOfEveryKind('connection-invariants');

function foreignKeysOn(db: DatabaseSyncLike): number {
  // SAFETY: PRAGMA foreign_keys answers one row with one INTEGER column.
  return (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
}

function orphanCount(db: DatabaseSyncLike): number {
  return db.prepare('PRAGMA foreign_key_check').all().length;
}

function readOn(open: () => DatabaseSyncLike): number {
  const db = open();
  try {
    return foreignKeysOn(db);
  } finally {
    closeHippoDb(db);
  }
}

const WRITE_PROBES = new Map<string, (root: string) => readonly number[]>([
  [
    'src/db/connect.ts:connectWithFacts#1',
    (root) => [readOn(() => openHippoDb(root)), readOn(() => openStoreAt(root))],
  ],
  [
    'src/db/grant.ts:withUnmigrated#1',
    (root) => [storeFilesOf(root).opens.grant.withUnmigrated(root, false, foreignKeysOn)],
  ],
]);

const parse = (source: string): ts.SourceFile => ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true);

describe('every connection that writes rows to hippo.db has foreign keys on before its first kept write', () => {
  it('gives each SQLite connection site in src a role, and finds no pragma that turns a constraint off', () => {
    const sites = connectionSites();
    expect(sites.map((site) => site.key).sort()).toEqual([...CONNECTION_ROLES.keys()].sort());
    const problems = sites.flatMap((site) => {
      const problem = roleProblem(site, CONNECTION_ROLES.get(site.key));
      return problem === undefined ? [] : [`${site.where}: ${problem}`];
    });
    expect(problems).toEqual([]);
    expect(constraintSwitches()).toEqual([]);
  });

  it('finds a connection site through an import alias, a destructured alias, a property and embedded source', () => {
    const source = `
      import { DatabaseSync as Db } from 'node:sqlite';
      import * as sqlite from 'node:sqlite';
      const { DatabaseSync: Loaded } = require('node:sqlite');
      const Again = Loaded;
      function viaImport() { return new Db(':memory:'); }
      function viaProperty(path) { return new sqlite.DatabaseSync(path, { readOnly: true }); }
      function viaAlias(path) { return new (Again as never)(path); }
      const WORKER = \`const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path);\`;
      class Opener { open(path) { return new sqlite['DatabaseSync'](path); } }
    `;
    const sites = connectionSitesIn(parse(source), 'probe.ts');
    expect(sites.map((site) => [site.key, site.memory, site.readOnly])).toEqual([
      ['probe.ts:viaImport#1', true, false],
      ['probe.ts:viaProperty#1', false, true],
      ['probe.ts:viaAlias#1', false, false],
      ['probe.ts:WORKER#1', false, false],
      ['probe.ts:open#1', false, false],
    ]);
    expect(roleProblem(sites[2]!, undefined)).toMatch(/no role/);
    expect(roleProblem(sites[2]!, 'read-only')).toMatch(/readOnly/);
    expect(roleProblem(sites[2]!, 'memory scratch')).toMatch(/:memory:/);
  });

  it('counts readOnly only when no later spread or property can turn it off', () => {
    const source = `
      import { DatabaseSync } from 'node:sqlite';
      function spreadAfter(path, options) { return new DatabaseSync(path, { readOnly: true, ...options }); }
      function spreadBefore(path, options) { return new DatabaseSync(path, { ...options, readOnly: true }); }
      function setAgain(path) { return new DatabaseSync(path, { readOnly: true, readOnly: false }); }
      function computed(path) { return new DatabaseSync(path, { readOnly: true, ['readOnly']: false }); }
    `;
    const sites = connectionSitesIn(parse(source), 'probe.ts');
    expect(sites.map((site) => [site.key, site.readOnly])).toEqual([
      ['probe.ts:spreadAfter#1', false],
      ['probe.ts:spreadBefore#1', true],
      ['probe.ts:setAgain#1', false],
      ['probe.ts:computed#1', false],
    ]);
  });

  it('keeps readOnly past a literal computed key, and drops it at a computed key it cannot read', () => {
    const source = `
      import { DatabaseSync } from 'node:sqlite';
      function literal(path) { return new DatabaseSync(path, { readOnly: true, ['timeout']: 1000 }); }
      function named(path, key) { return new DatabaseSync(path, { readOnly: true, [key]: false }); }
    `;
    const sites = connectionSitesIn(parse(source), 'probe.ts');
    expect(sites.map((site) => [site.key, site.readOnly])).toEqual([
      ['probe.ts:literal#1', true],
      ['probe.ts:named#1', false],
    ]);
  });

  it('reads every statement form a connection runs, and marks one it cannot read', () => {
    const source = `
      db.exec('PRAGMA a = 1');
      db.exec("BEGIN IMMEDIATE");
      db.prepare(\`PRAGMA b(\${mode})\`);
      db.exec(sql);
    `;
    expect(statementsInSource(parse(source))).toEqual([
      'PRAGMA a = 1',
      'BEGIN IMMEDIATE',
      'PRAGMA b(<value>)',
      '<not a literal: sql>',
    ]);
  });

  it('flags each SQLite form that turns a constraint off, and no form that keeps it on', () => {
    const off = [
      "db.exec('PRAGMA foreign_keys = OFF');",
      "db.exec('PRAGMA foreign_keys=0');",
      "db.exec('PRAGMA foreign_keys(OFF)');",
      'db.exec(`\n  PRAGMA foreign_keys(\n    OFF\n  )\n`);',
      "db.exec('PRAGMA main.foreign_keys ( false )');",
      `db.exec("PRAGMA foreign_keys = 'no'");`,
      "db.exec('PRAGMA ignore_check_constraints = ON');",
      "db.exec('PRAGMA defer_foreign_keys(1)');",
      "db.exec('PRAGMA writable_schema = 1');",
      "db.exec('PRAGMA legacy_alter_table = ON');",
      'new DatabaseSync(path, { enableForeignKeyConstraints: false });',
    ];
    const on = [
      "db.exec('PRAGMA foreign_keys = ON');",
      "db.exec('PRAGMA foreign_keys(1)');",
      "db.prepare('PRAGMA foreign_keys').get();",
      "db.exec('PRAGMA foreign_key_check');",
    ];
    expect(off.map((line) => switchesIn('probe.ts', line).length)).toEqual(off.map(() => 1));
    expect(on.flatMap((line) => switchesIn('probe.ts', line))).toEqual([]);
  });

  it('finds foreign keys on at run time on each connection site that writes a store', () => {
    const writers = connectionSites().filter((site) => CONNECTION_ROLES.get(site.key) === 'writes a store');
    expect([...WRITE_PROBES.keys()].sort()).toEqual(writers.map((site) => site.key).sort());
    for (const { root } of stores()) {
      for (const [key, probe] of WRITE_PROBES) {
        const on = probe(root);
        expect({ key, on }).toEqual({ key, on: on.map(() => 1) });
      }
    }
  });

  it('refuses every write on a read-only open', () => {
    for (const { root } of stores()) {
      const db = openHippoDbReadOnly(root);
      try {
        expect(attempt(db, "INSERT INTO meta(key, value) VALUES ('probe', '1')")).toMatch(/readonly/);
      } finally {
        closeHippoDb(db);
      }
    }
  });

  it('opens quality repair unmigrated with foreign keys on, so its delete of a memory leaves no orphan', async () => {
    for (const { root, db } of stores()) {
      const grant = storeFilesOf(root).opens.grant;
      expect(grant.withUnmigrated(root, false, foreignKeysOn)).toBe(1);
      const entry = createMemory('Found local migration files to be', {
        source: 'capture',
        confidence: 'observed',
        layer: Layer.Episodic,
      });
      writeEntry(root, entry);
      db.prepare(
        `INSERT INTO memory_physics (memory_id, position_blob, velocity_blob, mass, charge, temperature, last_simulation)
         VALUES (?, x'00', x'00', 1, 0, 1, '2026-01-01T00:00:00.000Z')`,
      ).run(entry.id);
      const result = await repairQualityOnce(storeFilesOf(root), 'default', PROTECTED_ROWS);
      expect(result?.appliedIds).toEqual([entry.id]);
      expect(db.prepare('SELECT memory_id FROM memory_physics WHERE memory_id = ?').all(entry.id)).toEqual([]);
      expect(orphanCount(db)).toBe(0);
    }
  });
});
