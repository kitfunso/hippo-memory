import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { packAndInstall } from '../../scripts/lib/pack-install.mjs';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { HOST_ROUTES, V1_ROUTES } from '../../src/surface/server/route-table.js';
import { TOOLS } from '../../src/surface/mcp/tools.js';
import { runModuleScriptIn } from '../_helpers/run-module-script.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const PACK_MS = 60_000;
const EXPORTS_MS = PACK_MS + 40_000;

const PACKED_EXPORTS = [
  "import { readFileSync } from 'node:fs';",
  "const subpaths = Object.keys(JSON.parse(readFileSync('node_modules/hippo-memory/package.json', 'utf-8')).exports);",
  'const names = {};',
  "for (const subpath of subpaths) names[subpath] = Object.keys(await import('hippo-memory' + subpath.slice(1))).sort();",
  'console.log(JSON.stringify(names));',
].join('\n');

const sorted = (names: readonly string[] | undefined): string[] => [...(names ?? [])].sort();

describe('surface a caller can see', () => {
  it('pins each CLI verb with its aliases and the kind of each flag it reads', () => {
    const verbs = Object.entries(COMMANDS).map(([name, row]) => [
      name,
      sorted(row.aliases),
      Object.fromEntries(Object.entries(row.flags).map(([kind, names]) => [kind, sorted(names)])),
    ]);
    expect(verbs).toMatchSnapshot();
  });

  it('pins each HTTP route in dispatch order, without its handler', () => {
    const v1 = V1_ROUTES.map(({ handler: _handler, ...route }) => route);
    expect({ v1, host: HOST_ROUTES }).toMatchSnapshot();
  });

  it('pins each MCP tool with its input schema', () => {
    expect(TOOLS.map((tool) => [tool.name, tool.inputSchema])).toMatchSnapshot();
  });

  it(
    'pins the names each package.json exports entry loads from the packed tarball',
    () => {
      const pack = packAndInstall(REPO_ROOT, { deadlineMs: PACK_MS });
      try {
        expect(runModuleScriptIn<Record<string, string[]>>(pack.installDir, PACKED_EXPORTS)).toMatchSnapshot();
      } finally {
        pack.cleanup();
      }
    },
    EXPORTS_MS,
  );
});
