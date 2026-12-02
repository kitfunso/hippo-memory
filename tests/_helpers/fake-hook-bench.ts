import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const DIST_IMPORT = /^import \{([^}]+)\} from '\.\.\/\.\.\/dist\/([^']+)';$/gm;

interface DistImport {
  readonly file: string;
  readonly names: readonly string[];
}

function benchDistImports(): DistImport[] {
  return [...readFileSync(BENCH, 'utf8').matchAll(DIST_IMPORT)].map(([, names = '', file = '']) => ({
    file,
    names: names.split(',').map((name) => name.trim()),
  }));
}

export interface FakeBuild {
  readonly firstImportTail?: string;
}

export function fakeBenchRepo(root: string, name: string, build: FakeBuild = {}): string {
  const repo = join(root, name);
  mkdirSync(join(repo, 'benchmarks', 'speed'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
  const imports = benchDistImports();
  if (imports.length === 0) throw new Error(`${BENCH} imports nothing from dist, so the fake build has no stubs`);
  for (const [i, { file, names }] of imports.entries()) {
    const exported = names.map((name) => `export const ${name} = 0;\n`).join('');
    const tail = i === 0 ? (build.firstImportTail ?? '') : '';
    mkdirSync(dirname(join(repo, 'dist', file)), { recursive: true });
    writeFileSync(join(repo, 'dist', file), `${exported}${tail}`);
  }
  return repo;
}
