// Plain JS so both the Astro build (readme.ts) and the Node drift guard in CI parse the README the same way.
export const REPO = 'https://github.com/kitfunso/hippo-memory';

// /llms-full.txt serves the README of this commit: the newest one that names no command still waiting for a release.
// Each release moves it (docs/release-policy.md), and check-readme-sync.mjs refuses a commit that is too new.
export const LLMS_README = 'de4a52a74f525fd7aff73694397e68164d760e5f';

const MD_ESCAPE = /\\([\\`*_{}[\]()#+\-.!|])/g;

/** @param {string} s */
export const unescapeMd = (s) => s.replace(MD_ESCAPE, '$1');

export const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/** Markdown to plain text for JSON-LD: code keeps its text, a link keeps its label, emphasis marks go.
 * @param {string} md */
export function mdText(md) {
  // Code spans wait behind U+E000 (private use, so never README text, and not a control character).
  /** @type {string[]} */
  const code = [];
  const text = md
    .replace(/`([^`]+)`/g, (_, c) => `\u{E000}${code.push(c) - 1}\u{E000}`)
    .replace(LINK, '$1')
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(?<![\\\w*])([*_])(?=\S)([^*_\n]*?\S)\1(?![\w*])/g, '$2');
  return unescapeMd(text).replace(/\u{E000}(\d+)\u{E000}/gu, (_, i) => code[Number(i)]);
}

/** @param {string} text @param {string} heading */
function section(text, heading) {
  const start = text.indexOf(`\n${heading}\n`);
  if (start < 0) throw new Error(`README.md has no "${heading}" section`);
  const end = text.indexOf('\n## ', start + heading.length + 2);
  return text.slice(start + heading.length + 2, end < 0 ? undefined : end);
}

/** @param {string} line */
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

/** @param {string} text README.md with \n line endings */
export function parseComparison(text) {
  const body = section(text, '## Comparison');
  const [header, , ...rowLines] = body.split('\n').filter((l) => l.startsWith('|'));
  if (!header || !rowLines.length) throw new Error('README.md Comparison section has no table');
  const systems = cellsOf(header).slice(1).map((cell, i) => {
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(cell);
    return { name: link ? link[1] : cell, href: link ? link[2] : REPO, self: i === 0 };
  });
  const rows = rowLines.map((line) => {
    const [feature, ...cells] = cellsOf(line).map((c) => unescapeMd(c));
    if (cells.length !== systems.length) {
      throw new Error(`README.md Comparison row "${feature}" has ${cells.length} cells, expected ${systems.length}`);
    }
    return { feature, cells };
  });
  // Footnotes open with an escaped asterisk and stay markdown, for mdInline.
  const footnotes = body.split('\n').filter((l) => l.startsWith('\\*'));
  if (!footnotes.length) throw new Error('README.md Comparison section has no footnotes');
  return { systems, rows, footnotes };
}

/** @param {string} text README.md with \n line endings */
export function parseFaq(text) {
  const items = section(text, '## FAQ').split('\n---')[0].split('\n### ').slice(1).map((block) => {
    const [q, ...rest] = block.split('\n');
    return { q: q.trim(), a: rest.join('\n').trim() };
  });
  if (!items.length || items.some((f) => !f.a)) throw new Error('README.md FAQ has no questions, or a question has no answer');
  return items;
}

export const HOST_ICON = {
  'Claude Code': 'i-claude',
  'Codex': 'i-codex',
  'Cursor': 'i-cursor',
  'GitHub Copilot': 'i-copilot',
  'Gemini CLI': 'i-gemini',
  'Pi': 'i-pi',
  'OpenClaw': 'i-openclaw',
  'OpenCode': 'i-opencode',
  'Hermes Agent': 'i-hermes',
  'Junie': 'i-junie',
  'Antigravity': 'i-antigravity',
  'Grok Build': 'i-grok',
  'Muse Code': 'i-muse',
  'Kiro': 'i-kiro',
  'any MCP client': 'i-mcp',
};

/** @param {string} text README.md with \n line endings */
export function worksWithNames(text) {
  const m = /^Works with:[ \t]+([^\n]*(?:\n[ \t]+[^\n]*)*)/m.exec(text);
  if (!m) throw new Error('README.md has no "Works with:" line');
  const names = m[1].split(',').map((s) => s.replace(/\s+/g, ' ').trim());
  if (names.some((n) => !n)) throw new Error('README.md "Works with:" list has an empty entry; indent each wrapped line of hosts');
  return names;
}

/** @param {string} text README.md with \n line endings */
export function parseWorksWith(text) {
  const names = worksWithNames(text);
  const unknown = names.filter((n) => !(n in HOST_ICON));
  if (unknown.length) throw new Error(`README.md "Works with:" names ${unknown.join(', ')} with no icon in HOST_ICON (readme-parse.mjs) and no symbol in the index.astro sprite`);
  return names.map((name) => ({ name, icon: HOST_ICON[name] }));
}

/** An .astro page without its HTML comments, line comments and Astro block comments, spaces inside the braces included. */
export const withoutComments = (text) =>
  text.replace(/<!--[\s\S]*?-->/g, '').replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '').replace(/\/\/[^\n]*/g, '');
