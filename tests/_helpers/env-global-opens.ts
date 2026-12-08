import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { createHost, type Host } from '../../src/host/host.js';
import * as importStores from '../../src/store/sqlite/maintenance/agent-import-stores.js';
import * as dashboard from '../../src/store/sqlite/reports/dashboard-reads.js';
import * as grant from '../../src/store/sqlite/runtime/grant.js';
import * as handles from '../../src/store/sqlite/runtime/handles.js';
import * as store from '../../src/store/sqlite/store.js';

export type GlobalOptional<O extends { readonly globalRoot: string }> = Omit<O, 'globalRoot'> & {
  readonly globalRoot?: string | undefined;
};

export const homeOf = (opts?: { readonly globalRoot?: string | undefined }): string =>
  opts?.globalRoot ?? hippoHomeDir();

export function sqliteStore(hippoRoot: string, opts?: GlobalOptional<grant.SqliteStoreOptions>) {
  return store.sqliteStore(hippoRoot, { ...opts, globalRoot: homeOf(opts) });
}

export function sqliteReach(opts: Omit<store.SqliteReachOptions, 'host'> & { readonly host?: Host }) {
  return store.sqliteReach({ ...opts, host: opts.host ?? createHost(hippoHomeDir()) });
}

export function storeFilesOf(hippoRoot: string, opts?: GlobalOptional<grant.HandleOptions>) {
  return handles.storeFilesOf(hippoRoot, { ...opts, globalRoot: homeOf(opts) });
}

export function handlesOf(hippoRoot: string, opts?: GlobalOptional<grant.HandleOptions>) {
  return handles.handlesOf(hippoRoot, { ...opts, globalRoot: homeOf(opts) });
}

export function initStore(hippoRoot: string, opts?: GlobalOptional<grant.SqliteStoreOptions>): void {
  handles.initStore(hippoRoot, { ...opts, globalRoot: homeOf(opts) });
}

export function grantFor(opts: GlobalOptional<grant.HandleOptions>) {
  return grant.grantFor({ ...opts, globalRoot: homeOf(opts) });
}

export function sqliteImportStores(opts: GlobalOptional<grant.SqliteStoreOptions>) {
  return importStores.sqliteImportStores({ ...opts, globalRoot: homeOf(opts) });
}

export function sqliteDashboardReads(hippoRoot: string, rules?: GlobalOptional<grant.SqliteStoreOptions>) {
  return dashboard.sqliteDashboardReads(hippoRoot, { ...rules, globalRoot: homeOf(rules) });
}
