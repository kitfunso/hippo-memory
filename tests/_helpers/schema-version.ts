import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Parsed from src/db/migrations/current.ts text so `getCurrentSchemaVersion()` assertions still check the code, not itself.
const dbSource = readFileSync(fileURLToPath(new URL('../../src/db/migrations/current.ts', import.meta.url)), 'utf8');
const match = /^export const CURRENT_SCHEMA_VERSION = (\d+);/m.exec(dbSource);
if (!match) throw new Error('CURRENT_SCHEMA_VERSION not found in src/db/migrations/current.ts');

export const LATEST_SCHEMA_VERSION: number = Number(match[1]);
export const LATEST_SCHEMA_VERSION_STR: string = match[1];
