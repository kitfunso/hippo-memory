import { createRequire } from 'node:module';
import type { Migration } from './types.js';

export const CURRENT_SCHEMA_VERSION = 67;

let chain: readonly Migration[] | undefined;

export function provideMigrationChain(migrations: readonly Migration[]): void {
  chain = migrations;
}

export function migrationChain(): readonly Migration[] {
  if (chain === undefined) createRequire(import.meta.url)('./index.js');
  if (chain === undefined) {
    throw new Error('src/db/migrations/index.js loaded without providing the chain');
  }
  return chain;
}
