import { readdirSync } from 'node:fs';

/** The published entry declarations: dist/index.d.ts, dist/server.d.ts and dist/entry/*.d.ts. */
export function entryFiles(root) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => p === 'index.d.ts' || p === 'server.d.ts' || /^entry\/[^/]+\.d\.ts$/.test(p))
    .sort();
}
