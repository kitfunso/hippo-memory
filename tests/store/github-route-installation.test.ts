import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { resolveTenant } from '../../src/surface/connectors/tenant-route.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
import { envTenant } from '../../src/base/util/env.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

let root: string;

function seed(write: (db: DatabaseSyncLike) => void): void {
  const db = openHippoDb(root);
  try {
    write(db);
  } finally {
    closeHippoDb(db);
  }
}

function addRepository(db: DatabaseSyncLike, repoFullName: string, tenant: string): void {
  db.prepare(`INSERT INTO github_repositories (repo_full_name, tenant_id, added_at) VALUES (?, ?, ?)`).run(
    repoFullName,
    tenant,
    new Date().toISOString(),
  );
}

function addInstallation(db: DatabaseSyncLike, installationId: string, tenant: string): void {
  db.prepare(`INSERT INTO github_installations (installation_id, tenant_id, added_at) VALUES (?, ?, ?)`).run(
    installationId,
    tenant,
    new Date().toISOString(),
  );
}

function routeOf(installationId: string | null, repoFullName: string): Promise<string | null> {
  return resolveTenant(
    sqliteStore(root),
    { connector: 'github', installationId, repoFullName },
    { hostTenant: envTenant(), allowUnknown: false },
  );
}

beforeEach(() => {
  root = makeRoot('github-route-installation');
  vi.stubEnv('HIPPO_TENANT', undefined);
  vi.stubEnv('GITHUB_ALLOW_UNKNOWN_INSTALLATION_FALLBACK', undefined);
});

afterEach(() => {
  removeDir(root);
  vi.unstubAllEnvs();
});

describe('a github delivery on an install routed by repository rows alone', () => {
  beforeEach(() => {
    seed((db) => {
      addRepository(db, 'acme/alpha-private', 'tenant-alpha');
      addRepository(db, 'acme/beta-private', 'tenant-beta');
    });
  });

  it('routes a delivery with no installation id to the tenant that registered the repository', async () => {
    expect(await routeOf(null, 'acme/alpha-private')).toBe('tenant-alpha');
  });

  it('parks a delivery whose installation id matches no row, for a registered repository', async () => {
    expect(await routeOf('999', 'acme/alpha-private')).toBeNull();
  });

  it('parks a delivery whose installation id matches no row, for an unregistered repository', async () => {
    expect(await routeOf('999', 'other/unregistered')).toBeNull();
  });

  it('routes a delivery whose installation id matches a row to that installation tenant', async () => {
    seed((db) => addInstallation(db, '12345', 'tenant-gamma'));
    expect(await routeOf('12345', 'acme/alpha-private')).toBe('tenant-gamma');
  });
});

describe('a github delivery on an install routed by installation rows alone', () => {
  beforeEach(() => {
    seed((db) => addInstallation(db, '12345', 'tenant-gamma'));
  });

  it('routes a delivery whose installation id matches a row to that installation tenant', async () => {
    expect(await routeOf('12345', 'acme/alpha-private')).toBe('tenant-gamma');
  });

  it('parks a delivery whose installation id matches no row', async () => {
    expect(await routeOf('999', 'acme/alpha-private')).toBeNull();
  });
});

describe('a github delivery on an install with no routing rows', () => {
  it('goes to the host tenant, with or without an installation id', async () => {
    expect(await routeOf('999', 'acme/alpha-private')).toBe(envTenant());
    expect(await routeOf(null, 'acme/alpha-private')).toBe(envTenant());
  });
});
