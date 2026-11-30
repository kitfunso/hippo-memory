import { describe, expect, it } from 'vitest';
import { countCodeLines } from '../../scripts/size/count.mjs';

const TREE = [
  {
    path: 'src/a.ts',
    text: ['// note', '/* open', ' * body', ' */', '*', 'const a = 1;', '', '   ', '#tag', 'const b = 2; // tail'].join(
      '\n',
    ),
  },
  { path: 'src/dir.v2/Makefile', text: 'all:\n' },
  { path: 'tests/a.test.ts', text: 'it();\n' },
  { path: 'scripts/run.sh', text: '#!/bin/sh\n# note\necho hi\n' },
  { path: 'scripts/x.py', text: '# c\r\n// not a comment in python\r\nx = 1\r\ny = 2\r\n' },
  { path: '.github/workflows/ci.yml', text: '# c\non: push\n' },
  { path: 'website/page.html', text: '<!-- c -->\n<p>x</p>\n' },
  { path: 'ui/app.css', text: '/* c */\na { b: c }\n' },
  { path: 'tools/t.mjs', text: 'export const t = 1;\n' },
  { path: 'docs/guide.ts', text: 'const d = 1;\n' },
  { path: 'README.md', text: 'one\ntwo\n' },
  { path: 'root.js', text: 'x\n' },
];

describe('scripts/size/count.mjs', () => {
  it('counts a line of a code file that is not blank, not only a comment and not under docs/', () => {
    expect(countCodeLines(TREE)).toEqual({
      code: { src: 3, tests: 1, scripts: 5, ci: 1, 'website, ui': 2, 'tools, python, ext': 1, other: 1 },
      code_total: 14,
      code_by_ext: { ts: 4, sh: 2, py: 3, yml: 1, html: 1, css: 1, mjs: 1, js: 1 },
    });
  });
});
