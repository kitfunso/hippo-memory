// Every hippo line of the README gets past the shared check of the command line, as it is copied.
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

// cmd and the zsh of a Mac pass on the comment after a line, so its words stay in.
function linesOf(markdown: string): string[][] {
  const blocks = markdown.split(/^ *```.*$/m).filter((_, i) => i % 2 === 1);
  const lines = blocks.flatMap((block) => block.replaceAll(/\\\r?\n/g, ' ').split(/\r?\n/));
  return lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith('hippo '))
    .map((line) => line.split(/ (?:\||<<?<?|>>?|&&|;) /)[0]!)
    .map((line) => [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].slice(1).map((m) => m[1] ?? m[2] ?? m[3]!));
}

it('no line of the README is refused for a word or a missing value', async () => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const cwd = makeRoot('readme-lines');
  for (const spec of Object.values(COMMANDS)) vi.spyOn(spec, 'run').mockResolvedValue(undefined);
  const lines = linesOf(readFileSync(new URL('../../README.md', import.meta.url), 'utf8'));
  expect(lines.length).toBeGreaterThan(70);
  const refused: string[] = [];
  for (const line of [...lines, ['init', '--scan']]) {
    const { stderr } = await runCliAs(line, { cwd });
    if (/Unexpected words? |Unknown flag |requires a value/.test(stderr)) {
      refused.push(`${line.join(' ')}: ${stderr.trim()}`);
    }
  }
  expect(refused).toEqual([]);
});
