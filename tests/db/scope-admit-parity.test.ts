// E10 lane A: the scope SQL, run on a real store's memories table, admits exactly what its JS twin admits.
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { closeHippoDb, RequestStores } from '../../src/db/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  ownScopeTouches,
  passesScopeFilterForRecall,
  PUBLIC_CONNECTOR_SCOPE_PREFIXES,
} from '../../src/base/scope/recall-scope.js';
import { recallProjectSql, scopeAdmitSql, touchableScopeSql } from '../../src/store/sqlite/runtime/rule-sql.js';
import { writeEntryIn } from '../../src/store/sqlite/fixtures.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { openStore } from '../../src/store/sqlite/runtime/handles.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import type { SqlFragment } from '../../src/db/sql.js';
import { arr, both, forAll, just, map, oneOf, pick } from '../_helpers/property.js';

const OWN_A = 'personal:private:a';
const HELD_B = 'quarantine:private:personal:private:b';
const SCOPES: ReadonlyArray<string | null> = [
  null,
  '',
  'team',
  'slack:private:C1',
  'SLACK:PRIVATE:x',
  'unknown:legacy',
  OWN_A,
  'personal:private:b',
  'Personal:private:a',
  'team:private:x_y',
  'team:private:xzy',
  'team:private:p%q',
  'team:private:pZZq',
  ' team:private:x_y',
  HELD_B,
  `quarantine:private:${OWN_A}`,
  `Quarantine:Private:${OWN_A}`,
  // An owner whose name ends in another person's scope.
  `personal:private:xx${OWN_A}`,
  'quarantine:private:slack:private:C1',
];

describe('scopeAdmitSql parity on a real store', () => {
  let root: string;
  let stored: Array<{ id: string; scope: string | null }>;

  function admittedBySql(col: '' | 'm.', ownScope?: string, and = '', grants?: readonly string[]): string[] {
    return idsWhere(scopeAdmitSql(col, ownScope, grants), and);
  }

  function idsWhere({ sql, params }: SqlFragment, and = ''): string[] {
    const db = openStore(root, storeFilesOf(root).opens);
    try {
      // SAFETY: the SELECT names only the id column.
      const rows = db
        .prepare(`SELECT id FROM memories m WHERE m.tenant_id = ? ${and}AND ${sql}`)
        .all('default', ...params) as Array<{ id: string }>;
      return rows.map((r) => r.id).sort();
    } finally {
      closeHippoDb(db);
    }
  }

  beforeAll(() => {
    root = makeRoot('scope-parity');
    SCOPES.forEach((scope, i) =>
      writeEntry(root, createMemory(`parity row number ${i}`, { scope, tenantId: 'default' })),
    );
    const db = openStore(root, storeFilesOf(root).opens);
    try {
      // SAFETY: the SELECT names the id and scope columns.
      stored = db.prepare('SELECT id, scope FROM memories').all() as Array<{ id: string; scope: string | null }>;
    } finally {
      closeHippoDb(db);
    }
  });

  afterAll(() => {
    removeDir(root);
  });

  it('stores every scope as written, so the parity runs over the whole list', () => {
    expect(stored.map((r) => r.scope).sort()).toEqual([...SCOPES].sort());
  });

  it.each([
    ['', undefined],
    ['m.', undefined],
    ['', OWN_A],
    ['m.', OWN_A],
    ['m.', 'Personal:private:a'],
  ] as const)('col %j, ownScope %s', (col, ownScope) => {
    const expected = stored
      .filter((r) => passesScopeFilterForRecall(r.scope, undefined, ownScope))
      .map((r) => r.id)
      .sort();
    expect(admittedBySql(col, ownScope)).toEqual(expected);
  });

  it.each([
    ['', undefined, ['slack:private:C1']],
    ['', undefined, ['slack:private:c1']],
    ['m.', OWN_A, ['slack:private:C1', 'personal:private:b', 'team']],
    ['m.', undefined, ['SLACK:PRIVATE:x']],
    ['', undefined, ['unknown:legacy']],
    ['', undefined, [HELD_B, 'quarantine:private:slack:private:C1']],
    ['', undefined, ['team:private:x_y', 'team:private:p%q']],
  ] as const)('col %j, ownScope %s, grants %j', (col, ownScope, grants) => {
    const expected = stored
      .filter((r) => passesScopeFilterForRecall(r.scope, undefined, ownScope, grants))
      .map((r) => r.id)
      .sort();
    expect(admittedBySql(col, ownScope, '', grants)).toEqual(expected);
  });

  it('a grant on the held scope of a personal row admits nothing', () => {
    expect(admittedBySql('', undefined, '', [HELD_B])).toEqual(admittedBySql('', undefined));
  });

  it.each([
    ['', undefined],
    ['m.', OWN_A],
    ['', 'personal:private:b'],
  ] as const)('touchableScopeSql, col %j, ownScope %s, matches ownScopeTouches', (col, ownScope) => {
    const touched = idsWhere(touchableScopeSql(col, ownScope));
    expect(touched).toEqual(
      stored
        .filter((r) => ownScopeTouches(ownScope ?? null, r.scope))
        .map((r) => r.id)
        .sort(),
    );
    const heldB = stored.find((r) => r.scope === HELD_B)!.id;
    expect(touched.includes(heldB)).toBe(ownScope === 'personal:private:b');
  });

  it('binds the owner, so LIKE wildcards in it match nothing extra', () => {
    const { sql, params } = scopeAdmitSql('', 'personal:private:%');
    expect(sql).not.toContain('personal:private:%');
    expect(params[params.length - 1]).toBe('personal:private:%');
    expect(admittedBySql('', 'personal:private:%')).toEqual(admittedBySql('', undefined));
  });

  it('keeps the own arm inside its parentheses, so a preceding AND still binds it', () => {
    const own = stored.find((r) => r.scope === OWN_A)!.id;
    const found = admittedBySql('m.', OWN_A, `AND m.id != '${own}' `);
    expect(found).not.toContain(own);
    expect(found).toEqual(admittedBySql('m.', undefined));
  });

  it("admits the owner's row only when its own scope is passed", () => {
    const own = stored.find((r) => r.scope === OWN_A)!.id;
    expect(admittedBySql('', OWN_A)).toContain(own);
    expect(admittedBySql('', undefined)).not.toContain(own);
    expect(admittedBySql('', 'personal:private:b')).not.toContain(own);
  });

  it('agrees with scopeAdmitSql and default-denies arbitrary mixed-case private scopes', async () => {
    const candidateChoices: readonly string[] = [
      'Slack:Private:C1',
      'GITHUB:PRIVATE:eng',
      'Jira:pRiVaTe:Room_9',
      'team:private:C1',
      'quarantine:private:unscoped',
      'Quarantine:Private:team:eng',
      'personal:private:alice',
      'Personal:Private:alice',
      'Slack:Private:p%q',
      'Team_1:pRiVaTe:x_y',
      'quarantine:private:p%q_r',
      'unknown:legacy',
    ];
    const openChoices: readonly (string | null)[] = [null, '', '   ', 'team:eng', 'team:a%b_c', 'team:private%x'];
    const cols: readonly ('' | 'm.')[] = ['', 'm.'];
    let seq = 0;
    const modes: readonly ('none' | 'own' | 'grant')[] = ['none', 'none', 'own', 'grant'];
    const gen = both(both(pick(candidateChoices), pick(openChoices)), both(pick(cols), pick(modes)));
    const session = new RequestStores();
    const files = storeFilesOf(root, { session });
    const db = openStore(root, files.opens);
    try {
      await forAll(86, 24, gen, ([[candidateScope, pubScope], [col, mode]]) => {
        const tenantId = `p-${seq++}`;
        const hasWildcard = candidateScope.includes('%') || candidateScope.includes('_');
        const siblingScope = hasWildcard
          ? candidateScope.replace(/%/g, 'ZZ').replace(/_/g, 'Z')
          : 'slack:private:other';
        const candEntry = createMemory(`candidate scope note ${seq}`, { scope: candidateScope, tenantId });
        const siblingEntry = createMemory(`sibling scope note ${seq}`, { scope: siblingScope, tenantId });
        const pubEntry = createMemory(`open scope note ${seq}`, { scope: pubScope, tenantId });
        writeEntryIn(files, candEntry);
        writeEntryIn(files, siblingEntry);
        writeEntryIn(files, pubEntry);

        const ownScope = mode === 'own' ? candidateScope : undefined;
        const grants = mode === 'grant' ? [candidateScope] : undefined;
        const { sql, params } = scopeAdmitSql(col, ownScope, grants);
        const alias = col === 'm.' ? ' m' : '';
        const stmt = db.prepare(`SELECT ${col}id FROM memories${alias} WHERE ${col}id = ? AND ${sql}`);

        const sqlCand = stmt.get(candEntry.id, ...params) !== undefined;
        const jsCand = passesScopeFilterForRecall(candidateScope, undefined, ownScope, grants);
        const sqlSibling = stmt.get(siblingEntry.id, ...params) !== undefined;
        const jsSibling = passesScopeFilterForRecall(siblingScope, undefined, ownScope, grants);
        const sqlPub = stmt.get(pubEntry.id, ...params) !== undefined;
        const jsPub = passesScopeFilterForRecall(pubScope, undefined, ownScope, grants);

        const expectedCand = mode === 'own' || (mode === 'grant' && !/^personal:private:/i.test(candidateScope));
        const outcome = {
          parity: sqlCand === jsCand && sqlSibling === jsSibling && sqlPub === jsPub,
          admit: jsCand === expectedCand && sqlCand === expectedCand && jsPub && !jsSibling,
        };
        expect(outcome).toEqual({ parity: true, admit: true });
      });
    } finally {
      session.close();
    }
  });
});

it('the scope rule in SQL and in code agree on any text, and hide each private scope no one opened', async () => {
  const name = pick(['slack', 'team', 'personal', 'quarantine', 'unknown', '', '%', '_', '\n', '\0', '\0', '\uFFFD']);
  const joint = pick([':private:', ':PRIVATE:', ':pr\u0131vate:', ':public:', ':legacy', 'unknown:legacy', ':']);
  const text = map(arr(oneOf([name, joint]), 1, 5), (parts) => parts.join(''));
  const db = new DatabaseSync(':memory:');
  let withZero = 0;
  // Half the runs name the scope itself as the caller's own or as a grant, since two random texts are seldom equal.
  const who = pick(['none', 'own', 'grant', 'other'] as const);
  await forAll(7, 4000, both(oneOf([just(null), text, text, text]), both(text, who)), ([scope, [other, by]]) => {
    if (scope?.includes('\0')) withZero++;
    const own = by === 'own' ? (scope ?? undefined) : undefined;
    const grants = by === 'grant' && scope !== null ? [scope, other] : by === 'other' ? [other] : [];
    const { sql, params } = scopeAdmitSql('', own, grants);
    const found = db.prepare(`SELECT ${sql} AS yes FROM (SELECT ? AS scope)`).get(...params, scope);
    const code = passesScopeFilterForRecall(scope, undefined, own, grants);
    expect(Boolean(found?.yes)).toBe(code);
    if (/:private:|[\0\uFFFD]/i.test(scope ?? '') && own === undefined && !grants.includes(scope!)) {
      expect(code).toBe(false);
    }
  });
  expect(withZero).toBeGreaterThan(500);
  db.close();
});

describe('recallProjectSql', () => {
  it('takes a connector tag in its exact case only, as the Postgres store does', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE memories (scope TEXT, tags_json TEXT, origin_project TEXT)');
    const insert = db.prepare('INSERT INTO memories VALUES (?, ?, NULL)');
    for (const tag of ['source:slack', 'SOURCE:SLACK']) {
      insert.run(`${PUBLIC_CONNECTOR_SCOPE_PREFIXES[0]}team`, JSON.stringify([tag]));
    }
    const { sql, params } = recallProjectSql(['payments']);

    const rows = db.prepare(`SELECT tags_json FROM memories WHERE ${sql}`).all(...params);

    expect(rows.map((row) => row.tags_json)).toEqual(['["source:slack"]']);
    db.close();
  });
});
