import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import site from '../../website/src/data/hook-counts.json' with { type: 'json' };
import { hookCounts } from '../../scripts/lib/hook-counts.mjs';

const llms = readFileSync('website/public/llms.txt', 'utf8');
const NUMBER = '\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve';
// A rival's own number ("A plugin with 12 hooks") stays written by hand.
const WRITTEN = new RegExp(`(?<!A plugin with )\\b(${NUMBER})(\\s+\\w+)?\\s+hooks?\\b`, 'gi');

describe("the website's hook numbers", () => {
  it('match the hooks that this code installs, once no change note waits for a release', async () => {
    const waiting = readdirSync('changelog.d').filter((name) => name !== 'README.md');
    const counts = await hookCounts();
    expect(counts.claudeCode).toBeGreaterThan(0);
    if (waiting.length === 0) expect(site).toMatchObject(counts);
  });

  it('are the same in llms.txt', () => {
    expect([...llms.matchAll(/adds (\d+) hook entries/g)].map((m) => Number(m[1]))).toEqual([
      site.claudeCode,
      site.codex,
    ]);
  });

  it('are written by hand on no page', () => {
    const files = readdirSync('website/src', { recursive: true, encoding: 'utf8' });
    const found = files
      .filter((name) => /\.(astro|ts|tsx)$/.test(name))
      .flatMap((name) =>
        [...readFileSync(join('website/src', name), 'utf8').matchAll(WRITTEN)].map(([text]) => `${name}: ${text}`),
      );
    expect(found).toEqual([]);
  });
});
