import { describe, expect, it } from 'vitest';
import { parseWorksWith, withoutComments } from '../../website/src/content/readme-parse.mjs';

const readme = (indent: string) =>
  `# hippo\n\n\`\`\`\nWorks with:    Claude Code, Codex,\n${indent}Kiro\nStorage:       SQLite\n\`\`\`\n`;

describe('README "Works with:" hosts', () => {
  it.each([
    ['aligned', '               '],
    ['tab', '\t'],
    ['one space', ' '],
  ])('keeps a host wrapped onto a %s-indented line', (_, indent) => {
    expect(parseWorksWith(readme(indent)).map((host) => host.name)).toEqual(['Claude Code', 'Codex', 'Kiro']);
  });

  it('refuses a list that an unindented line cuts short', () => {
    expect(() => parseWorksWith(readme(''))).toThrow(/empty entry/);
  });

  it.each([
    ['an HTML comment', '<!-- <symbol id="i-kiro"></symbol> -->'],
    ['an Astro block comment', '{/* <symbol id="i-kiro"></symbol> */}'],
    ['a spaced Astro block comment', '{ /* <symbol id="i-kiro"></symbol> */ }'],
    ['an Astro block comment over lines', '{\n  /*\n  <symbol id="i-kiro"></symbol>\n  */\n}'],
  ])('does not count a host icon inside %s as defined', (_, sprite) => {
    expect(withoutComments(`<svg>${sprite}<symbol id="i-codex"></symbol></svg>`)).toBe(
      '<svg><symbol id="i-codex"></symbol></svg>',
    );
  });
});
