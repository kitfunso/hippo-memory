import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { remember, promote, supersede } from '../../src/api/index.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { ConflictError } from '../../src/base/errors/api-errors.js';
import { makeRoot } from '../_helpers/make-root.js';
import { supersedeNow } from '../_helpers/supersede-now.js';
import { gateFirstWrite } from '../_helpers/write-gate.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { loadConfig } from '../../src/host/config-file.js';
import { readEntry } from '../_helpers/root-forms.js';
import { testInfra } from '../_helpers/infra.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

/**
 * Typed wrapper around a single-row SQL lookup. Every call site below
 * passes a SELECT whose column list matches T exactly, so the cast is sound.
 */
function queryRow<T>(db: DatabaseSyncLike, sql: string, ...params: unknown[]): T | undefined {
  // SAFETY: each call site's SELECT explicitly lists the columns matching T.
  return db.prepare(sql).get(...params) as T | undefined;
}

// A caller's tenant bounds promote, supersede and key minting, so one tenant can never touch another's rows.

describe('api tenant isolation', () => {
  let home: string;
  let globalHome: string;

  beforeEach(() => {
    home = makeRoot('api-tenant');
    globalHome = makeRoot('api-tenant-global');
    vi.stubEnv('HIPPO_HOME', globalHome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(globalHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // ---- Test 1: promote cross-tenant denied ----------------------------------
  it('promote refuses to promote a row that belongs to another tenant', async () => {
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'alpha-row promote-cross-tenant canary',
    });

    await expect(
      promote(
        {
          store: sqliteStore(home),
          config: loadConfig(home),
          tenantId: 'bravo',
          actor: { subject: 'api_key:bravo-key', role: 'admin' },
          infra: testInfra(),
        },
        created.id,
      ),
    ).rejects.toThrow(/memory not found/i);

    // The original row must still exist on the local root, untouched.
    const db = openHippoDb(home);
    try {
      const row = queryRow<{ tenant_id: string }>(db, `SELECT tenant_id FROM memories WHERE id = ?`, created.id);
      expect(row!.tenant_id).toBe('alpha');
    } finally {
      closeHippoDb(db);
    }

    // The global root must NOT have a copy. copyToGlobal must never have
    // run because the tenant pre-check throws before it does.
    const gdb = openHippoDb(globalHome);
    try {
      const grows = queryRow<{ c: number }>(gdb, `SELECT COUNT(*) AS c FROM memories`)!;
      expect(Number(grows.c)).toBe(0);
    } finally {
      closeHippoDb(gdb);
    }
  });

  it('promote copies a memory to the global store only when the caller is in its tenant, whatever tenants ask', async () => {
    const tenants = ['alpha', 'bravo', 'carol', 'default'];
    let run = 0;
    await forAll(118, 8, both(pick(tenants), pick(tenants)), async ([owner, caller]) => {
      const content = `promote tenant canary ${run++}`;
      const created = await remember(apiCtx(home, owner, { subject: 'cli', role: 'admin' }), { content });
      const asker = apiCtx(home, caller, { subject: `api_key:${caller}-key`, role: 'admin' });
      let asked = 'promoted';
      try {
        await promote(asker, created.id);
      } catch (err) {
        if (!(err instanceof Error) || !/memory not found/i.test(err.message)) throw err;
        asked = 'refused';
      }
      const gdb = openHippoDb(globalHome);
      let copies: number;
      try {
        copies = Number(
          queryRow<{ c: number }>(gdb, `SELECT COUNT(*) AS c FROM memories WHERE content = ?`, content)!.c,
        );
      } finally {
        closeHippoDb(gdb);
      }
      const right = caller === owner ? asked === 'promoted' && copies === 1 : asked === 'refused' && copies === 0;
      expect(right ? 'own tenant only' : 'crossed tenants').toBe('own tenant only');
    });
  });

  it('of any number of writers that all read a row before any supersedes it, one wins and its successor is the only live one', async () => {
    const alpha = (): FullContext => apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' });
    let run = 0;
    await forAll(119, 6, int(2, 4), async (writers) => {
      const created = await remember(alpha(), { content: `supersede race canary ${run++}` });
      let reads = 0;
      let allRead = (): void => {};
      const barrier = new Promise<void>((resolve) => {
        allRead = resolve;
      });
      const writer = (): FullContext => {
        const ctx = alpha();
        const { store } = ctx;
        return {
          ...ctx,
          store: {
            ...store,
            entriesByIds: async (...args) => {
              const rows = await store.entriesByIds(...args);
              if (++reads === writers) allRead();
              return rows;
            },
            entryWrites: {
              ...store.entryWrites,
              supersede: async (...args: Parameters<typeof store.entryWrites.supersede>) => {
                await barrier;
                return store.entryWrites.supersede(...args);
              },
            },
          },
        };
      };
      const contents = Array.from({ length: writers }, (_, i) => `successor ${i} of ${created.id}`);
      const settled = await Promise.allSettled(contents.map((content) => supersede(writer(), created.id, content)));
      const won: string[] = [];
      for (const result of settled) {
        if (result.status === 'fulfilled') won.push(result.value.newId);
        else if (!(result.reason instanceof ConflictError)) throw result.reason;
      }
      const db = openHippoDb(home);
      let live: number;
      try {
        live = Number(
          queryRow<{ c: number }>(
            db,
            `SELECT COUNT(*) AS c FROM memories WHERE superseded_by IS NULL AND content IN (SELECT value FROM json_each(?))`,
            JSON.stringify(contents),
          )!.c,
        );
      } finally {
        closeHippoDb(db);
      }
      const chained = readEntry(home, created.id, 'alpha')?.supersededBy;
      const one = won.length === 1 && chained === won[0] && live === 1;
      expect(one ? 'one successor, in the chain' : 'a successor outside the chain').toBe('one successor, in the chain');
    });
  });

  // The loser read the row before the winner committed, so its early check passed: only the guarded UPDATE can refuse it.
  it('supersede refuses the writer that read the row before another writer superseded it', async () => {
    const alpha = (): FullContext => apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' });
    const created = await remember(alpha(), { content: 'alpha-row supersede CAS race canary' });

    const ctx = alpha();
    const { store } = ctx;
    const readAs: (string | null)[] = [];
    let successorId = '';
    const loser: FullContext = {
      ...ctx,
      store: {
        ...store,
        entriesByIds: async (...args) => {
          const rows = await store.entriesByIds(...args);
          readAs.push(...rows.map((row) => row.supersededBy));
          return rows;
        },
        entryWrites: {
          ...store.entryWrites,
          supersede: gateFirstWrite(
            (...args: Parameters<typeof store.entryWrites.supersede>) => store.entryWrites.supersede(...args),
            async () => {
              successorId = await supersedeNow(alpha(), created.id, 'the winner');
            },
          ),
        },
      },
    };
    const refused = supersede(loser, created.id, 'the loser');
    await expect(refused).rejects.toBeInstanceOf(ConflictError);
    await expect(refused).rejects.toThrow(`Memory ${created.id} already superseded by another writer`);
    // A read after the winner's commit would see its successor and refuse at the early check instead.
    expect(readAs).toEqual([null]);

    const db = openHippoDb(home);
    try {
      const old = queryRow<{ superseded_by: string | null }>(
        db,
        `SELECT superseded_by FROM memories WHERE id = ?`,
        created.id,
      );
      expect(old?.superseded_by).toBe(successorId);
      // The loser's transaction rolled back whole: no successor row and no supersede row of its own.
      const rows = queryRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM memories WHERE tenant_id = 'alpha'`);
      expect(Number(rows?.c)).toBe(2);
      expect(listAuditEvents(db, { tenantId: 'alpha', op: 'supersede' }).map((e) => e.targetId)).toEqual([created.id]);
    } finally {
      closeHippoDb(db);
    }
    await expect(supersede(alpha(), created.id, 'a later writer')).rejects.toThrow(
      `is already superseded by ${successorId}`,
    );
  });

  // ---- Test 6: supersede CAS — clean path -----------------------------------
  it('supersede CAS clean path: both rows present, audit row written, chain pointer set', async () => {
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'alpha-row supersede clean-path canary',
    });

    const result = await supersede(
      apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }),
      created.id,
      'fresh replacement content',
    );

    expect(result.ok).toBe(true);
    expect(result.oldId).toBe(created.id);
    expect(result.newId).toMatch(/^mem_/);

    // Old row carries the chain pointer.
    const oldEntry = readEntry(home, created.id, 'alpha');
    expect(oldEntry).not.toBeNull();
    expect(oldEntry!.supersededBy).toBe(result.newId);

    // New row landed.
    const newEntry = readEntry(home, result.newId, 'alpha');
    expect(newEntry).not.toBeNull();
    expect(newEntry!.content).toBe('fresh replacement content');
    expect(newEntry!.tenantId).toBe('alpha');

    // Audit log: 'supersede' op with newId metadata + 'remember' for the new row.
    const db = openHippoDb(home);
    try {
      const supersedeEvents = listAuditEvents(db, { tenantId: 'alpha', op: 'supersede' });
      const supersedeRow = supersedeEvents.find((e) => e.targetId === created.id);
      // SAFETY: supersede() writes its audit_log row with metadata={ newId }
      // (see api.ts supersede()), so newId is present on this row.
      expect((supersedeRow!.metadata as { newId?: string }).newId).toBe(result.newId);

      const rememberEvents = listAuditEvents(db, { tenantId: 'alpha', op: 'remember' });
      const rememberRow = rememberEvents.find((e) => e.targetId === result.newId);
      expect(rememberRow?.targetId).toBe(result.newId);
    } finally {
      closeHippoDb(db);
    }
  });

  // ---- Test 7: supersede CAS — tenant-scoped --------------------------------
  it('supersede across tenants throws "Memory not found" via readEntry tenant scope', async () => {
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'alpha-row supersede tenant-scope canary',
    });

    await expect(
      supersede(
        apiCtx(home, 'bravo', { subject: 'api_key:bravo-key', role: 'admin' }),
        created.id,
        'cross-tenant supersede attempt',
      ),
    ).rejects.toThrow(/memory not found/i);

    // The original row is untouched: no superseded_by, no new memory created.
    const db = openHippoDb(home);
    try {
      const row = queryRow<{ tenant_id: string; superseded_by: string | null }>(
        db,
        `SELECT tenant_id, superseded_by FROM memories WHERE id = ?`,
        created.id,
      );
      expect(row!.tenant_id).toBe('alpha');
      expect(row!.superseded_by).toBeNull();

      const totalRows = queryRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM memories`)!;
      expect(Number(totalRows.c)).toBe(1);
    } finally {
      closeHippoDb(db);
    }
  });
});

// ---------------------------------------------------------------------------
// Test 4: authCreate body tenantId ignored (HTTP layer regression)
// ---------------------------------------------------------------------------
//
// HTTP POST /v1/auth/keys with a Bearer for tenant alpha and a body
// containing tenantId='bravo' must mint the key for ALPHA, not bravo.
// The body field is ignored at the HTTP layer; opts.tenantId no longer
// exists on AuthCreateOptions.

describe('authCreate HTTP body.tenantId ignored', () => {
  let home: string;
  let globalHome: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    home = makeRoot('api-authcreate');
    globalHome = makeRoot('api-authcreate-global');
    vi.stubEnv('HIPPO_HOME', globalHome);
    handle = await serve({ hippoRoot: home, port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(globalHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('POST /v1/auth/keys ignores body.tenantId, binds key to bearer tenant', async () => {
    // Mint an alpha key directly so we have a Bearer for tenant alpha.
    const db = openHippoDb(home);
    let alphaPlaintext: string;
    try {
      const created = createApiKey(db, { tenantId: 'alpha', label: 'alpha-bootstrap', role: 'admin' });
      alphaPlaintext = created.plaintext;
    } finally {
      closeHippoDb(db);
    }

    // Call POST /v1/auth/keys as alpha but try to smuggle tenantId='bravo'
    // in the body. The route handler must drop body.tenantId and bind the
    // new key to ctx.tenantId='alpha'.
    const res = await fetch(`${handle.url}/v1/auth/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${alphaPlaintext}`,
      },
      body: JSON.stringify({ tenantId: 'bravo', label: 'should-be-alpha' }),
    });
    expect(res.status).toBe(200);
    // SAFETY: POST /v1/auth/keys returns AuthCreateResult {keyId, plaintext,
    // tenantId, role} verbatim via sendJson (src/api/index.ts authCreate + the
    // /v1/auth/keys route in src/server.ts).
    const body = (await res.json()) as { keyId: string; plaintext: string; tenantId: string };
    expect(body.tenantId).toBe('alpha');
    expect(body.keyId).toMatch(/^hk_/);

    // Confirm in the DB: the api_keys row carries tenant_id='alpha'.
    const db2 = openHippoDb(home);
    try {
      const row = queryRow<{ tenant_id: string }>(db2, `SELECT tenant_id FROM api_keys WHERE key_id = ?`, body.keyId);
      expect(row!.tenant_id).toBe('alpha');
    } finally {
      closeHippoDb(db2);
    }
  });
});
