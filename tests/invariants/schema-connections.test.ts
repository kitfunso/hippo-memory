import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PROTECTED_ROWS } from '../../src/base/memory/memory-audit.js';
import { Layer } from '../../src/base/memory/entry.js';
import { closeHippoDb, openHippoDb, openHippoDbReadOnly, type DatabaseSyncLike } from '../../src/db/index.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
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

  it('opens every connection on the sealed read path with readOnly or in memory', () => {
    const sealedScopes = new Set(['sealedOpen', 'sealedStore', 'headerOf', 'emptyReadOnlyStore', 'readOnlyStore']);
    const sealed = connectionSites().filter((site) => {
      if (site.file !== 'src/db/connect.ts') return false;
      const scope = site.key.slice('src/db/connect.ts:'.length).split(/[>#]/, 1)[0] ?? '';
      return sealedScopes.has(scope);
    });
    const problems = sealed
      .filter((site) => !site.memory && !site.readOnly)
      .map((site) => `${site.key} (${site.where}): sealed path opened without readOnly`);
    const hasSealedOpen = sealed.some((site) => site.key === 'src/db/connect.ts:sealedOpen#1');
    expect({ hasSealedOpen, problems }).toEqual({ hasSealedOpen: true, problems: [] });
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

  it('finds a connection site through a quoted or literal computed key that destructures the module', () => {
    const source = `
      const { ['DatabaseSync']: Computed } = require('node:sqlite');
      const { 'DatabaseSync': Quoted } = require('node:sqlite');
      const { DatabaseSync: Plain, constants } = require('node:sqlite');
      function viaComputed(path) { return new Computed(path); }
      function viaQuoted(path) { return new Quoted(path); }
      function viaPlain(path) { return new Plain(path, { readOnly: true }); }
    `;
    const sites = connectionSitesIn(parse(source), 'probe.ts');
    expect(sites.map((site) => [site.key, site.readOnly, site.unresolved])).toEqual([
      ['probe.ts:viaComputed#1', false, undefined],
      ['probe.ts:viaQuoted#1', false, undefined],
      ['probe.ts:viaPlain#1', true, undefined],
    ]);
  });

  it('fails on each binding of the module and each use of the class it does not resolve, and names the site', () => {
    const forms = [
      "const { [key]: Db } = require('node:sqlite');",
      "const { ...all } = require('node:sqlite');",
      "const sqlite = require('node:sqlite'); open(sqlite);",
      "import * as sqlite from 'node:sqlite'; const Db = sqlite[key];",
      "async function load() { return await import('node:sqlite'); }",
      "export * as sqlite from 'node:sqlite';",
      "import { DatabaseSync } from 'node:sqlite'; Reflect.construct(DatabaseSync, [path]);",
      "import { DatabaseSync } from 'node:sqlite'; let Db; Db = DatabaseSync;",
      "import { DatabaseSync } from 'node:sqlite'; class Mine extends DatabaseSync {}",
      "import { DatabaseSync } from 'node:sqlite'; export default DatabaseSync;",
      "const { DatabaseSync: { prototype } } = require('node:sqlite');",
    ];
    const found = forms.map((source) => connectionSitesIn(parse(source), 'probe.ts'));
    expect(found.map((sites) => sites.length > 0 && sites.every((site) => site.unresolved !== undefined))).toEqual(
      forms.map(() => true),
    );
    const site = found[2]![0]!;
    expect([site.where, roleProblem(site, 'writes a store')]).toEqual([
      'probe.ts:1',
      'sqlite holds node:sqlite in a form the census does not resolve',
    ]);
  });

  it('follows the module and the class by their binding, so a name bound again in another scope is not them', () => {
    const source = `
      import * as sqlite from 'node:sqlite';
      import { DatabaseSync } from 'node:sqlite';
      function open(path) { return new sqlite.DatabaseSync(path); }
      function count(sqlite: number) { return sqlite + 1; }
      function build(DatabaseSync: () => object) { return new DatabaseSync(); }
      function plain(path) { return new DatabaseSync(path); }
    `;
    const sites = connectionSitesIn(parse(source), 'probe.ts');
    expect(sites.map((site) => [site.key, site.unresolved])).toEqual([
      ['probe.ts:open#1', undefined],
      ['probe.ts:plain#1', undefined],
    ]);
  });

  it('fails on an assignment that writes a name of the class, and names its line', () => {
    const forms = [
      "import * as wrapper from './sqlite.js'; let DatabaseSync; ({ DatabaseSync } = wrapper); new DatabaseSync(p);",
      'let Db; ({ DatabaseSync: Db } = wrapper);',
      "let Db; ({ 'DatabaseSync': Db } = wrapper);",
      'let Db; ({ a: DatabaseSync } = wrapper);',
      'let DatabaseSync; DatabaseSync = load();',
      'let DatabaseSync; for ({ DatabaseSync } of wrappers);',
    ];
    const found = forms.map((source) => connectionSitesIn(parse(source), 'probe.ts'));
    expect(found.map((sites) => sites.length > 0 && sites.every((site) => site.unresolved !== undefined))).toEqual(
      forms.map(() => true),
    );
    expect(found[0]!.map((site) => [site.where, site.unresolved])).toEqual([
      ['probe.ts:1', 'DatabaseSync writes DatabaseSync in a form the census does not follow'],
    ]);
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

  it('reads each statement of a string that holds more than one, so the role check sees the second', () => {
    const source = `
      db.exec('PRAGMA a = 1; DELETE FROM t');
      db.exec("BEGIN; PRAGMA b = 'x;y';");
    `;
    expect(statementsInSource(parse(source))).toEqual(['PRAGMA a = 1', 'DELETE FROM t', 'BEGIN', "PRAGMA b = 'x;y'"]);
  });

  it('reads exec and prepare by any member syntax, and marks every other way to reach a connection method', () => {
    const source = `
      db['exec']('SELECT 1');
      db[\`prepare\`]("DELETE FROM t");
      db.close();
      db[method]('PRAGMA x');
      const { exec } = db;
      ({ prepare: run } = db);
      db.exec.call(db, 'SELECT 2');
      db.enableLoadExtension(true);
      Reflect.get(db, 'loadExtension');
    `;
    expect(statementsInSource(parse(source))).toEqual([
      'SELECT 1',
      'DELETE FROM t',
      '<a member the census cannot name: db[method]>',
      '<takes exec in a form the census does not resolve: exec>',
      '<takes prepare in a form the census does not resolve: prepare: run>',
      '<exec is used but not called: db.exec>',
      '<calls enableLoadExtension, a connection method other than exec, prepare and close>',
      "<takes loadExtension in a form the census does not resolve: Reflect.get(db, 'loadExtension')>",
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
