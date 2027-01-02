import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const integrations = new URL('../../integrations/', import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, integrations), 'utf8').replace(/\r\n/g, '\n');

describe('integrations/frameworks.md', () => {
  it('shows the exact text of each file in examples/, and no other Python', () => {
    const page = read('frameworks.md');
    const linked = page.matchAll(/\]\(examples\/(\w+\.py)\):\n\n```python\n(.*?)```/gs);
    const shown = Object.fromEntries([...linked].map(([, name, code]) => [name, code]));
    const names = readdirSync(new URL('examples/', integrations)).filter((n) => n.endsWith('.py'));
    const files = Object.fromEntries(names.map((name) => [name, read(`examples/${name}`)]));

    expect(shown).toEqual(files);
    expect(page.match(/^```py(thon)?$/gm)).toHaveLength(names.length);
    for (const code of Object.values(files)) {
      expect(code.trimEnd().split('\n').length).toBeLessThanOrEqual(25);
    }
  });
});
