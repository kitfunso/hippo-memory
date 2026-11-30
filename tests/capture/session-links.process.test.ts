import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(__dirname, '..', '..');
const DIST = path.join(REPO, 'dist');
const HEAVY = /(?:^|\/)(?:store|db|server|api)(?:\/|\.js$)|(?:^|\/)index\.js$/;

const HOOK = `
const urls = [];
export async function resolve(specifier, context, next) {
  if (specifier === 'sentinel:urls') {
    return {
      url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(urls)),
      shortCircuit: true,
    };
  }
  const resolved = await next(specifier, context);
  urls.push(resolved.url);
  return resolved;
}
`;

const SCRIPT = `
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(HOOK)}), import.meta.url);
const entry = await import('hippo-memory/session-text');
const { default: urls } = await import('sentinel:urls');
console.log(JSON.stringify({ urls, exports: Object.keys(entry) }));
`;

describe('hippo-memory/session-text, loaded from the build', () => {
  it('exports the session link readers and loads no store, database or server module', () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
      cwd: REPO,
      encoding: 'utf-8',
    });
    expect(child.status, child.stderr).toBe(0);
    // SAFETY: the script prints exactly this JSON shape.
    const { urls, exports } = JSON.parse(child.stdout) as { urls: string[]; exports: string[] };

    expect(exports).toEqual(expect.arrayContaining(['createdPullRefs', 'seenBlockHashes', 'githubArtifactRef']));
    const loaded = urls
      .filter((u) => u.startsWith('file:'))
      .map((u) => path.relative(DIST, fileURLToPath(u)).replace(/\\/g, '/'));
    expect(loaded).toEqual(
      expect.arrayContaining([
        'surface/capture/session-links.js',
        'surface/connectors/github/ref.js',
        'base/util/token-text.js',
      ]),
    );
    expect(loaded.filter((f) => f.startsWith('..') || HEAVY.test(f))).toEqual([]);
  });
});
