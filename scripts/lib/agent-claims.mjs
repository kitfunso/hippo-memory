// Finds the agent claims of the website and of the README's "Works with" line that say more than the agent inventory.
import ts from 'typescript';
import { worksWithNames } from '../../website/src/content/readme-parse.mjs';

const PROVEN = new Set(['shipped', 'verified']);

const lists = (kind) => ({
  need: kind,
  gap: (entry) => (entry.integration.includes(kind) ? null : `lists ${entry.integration.join(', ')}`),
});
const everyMode = (key) => ({
  need: `${key} shipped in each mode`,
  gap: (entry) => {
    const open = entry.modes.filter((mode) => !PROVEN.has(mode[key])).map((mode) => `${mode[key]} for "${mode.name}"`);
    return open.length ? `has ${open.join(', ')}` : null;
  },
});
const route = (key) => ({
  need: `routes.${key}`,
  gap: (entry, sentence) => {
    if (!entry.routes[key]) return 'has null';
    return /opt-in/i.test(entry.routes[key]) && !/opt-in/i.test(sentence) ? 'says it is opt-in' : null;
  },
});

// Longest phrase first, since a phrase takes its words out of the sentence before the next one looks.
const PHRASES = [
  [/\bsaves? (?:your |the )?task before compaction\b/gi, everyMode('checkpointBeforeLoss')],
  [/\bsaves? (?:your |the )?(?:lessons|memories) before compaction\b/gi, everyMode('lessonsBeforeLoss')],
  [/\bstores? failed tool calls\b/gi, route('toolFailureCapture')],
  [/\bcaptures? lessons when the session ends\b|\bcapturing [\w ]+ sessions\b/gi, route('sessionEndCapture')],
  [/[\w-]+\.md\b/gi, lists('instruction-file')],
  [/\bhooks?\b/gi, lists('native-hooks')],
  [/\bplugin\b/gi, lists('native-plugin')],
  [/\bmcp(?:\.json)?\b|\b(?:memory )?tools\b/gi, lists('mcp-recipe')],
];
const COMMAND = /`hippo [^`]*`/g;
// Whole words: the "in" of "opt-in" stays.
const LINKING = /(?<![\w-])(?:a|an|the|and|or|in|also|block|reads)(?![\w-])/gi;
const NEGATION = /\b(?:no|not|never|without|cannot|neither|nor|lacks?|instead)\b|n['\u2019]t\b/i;
const NO_NAME = /^(?:\d.*|others?|more|)$|[{}<>&]/i;

const quote = (text) => `"${text.length > 100 ? `${text.slice(0, 97)}...` : text}"`;
const squeeze = (text) => text.replace(/\s+/g, ' ').trim();
const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** Comments blanked in place, so every line number still holds. */
const blankComments = (page) =>
  page.replace(/<!--[\s\S]*?-->|\{\s*\/\*[\s\S]*?\*\/\s*\}/g, (comment) => comment.replace(/[^\n]/g, ' '));

const LABEL = /\b(?:title|alt|aria-label)=(?:"[^"]+"|\{[^}]*\})|<title>[^<]+/g;

function homeRow(html) {
  const text = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
  const name = /<b>([^<]*)<\/b>/.exec(text);
  if (!name || text.includes('{')) return { unread: squeeze(text) };
  return { name: squeeze(name[1]), words: squeeze(text.replace(name[0], ' ').replace(/<[^>]*>/g, ' ')) };
}

function homeRows(page) {
  const text = blankComments(page);
  const rows = [];
  for (const list of text.matchAll(/<ul\b[^>]*\bclass="(?:[^"]* )?agents(?: [^"]*)?"[^>]*>([\s\S]*?)<\/ul>/g)) {
    const start = list.index + list[0].indexOf('>') + 1;
    const rest = list[1].replace(/<li\b[^>]*>([\s\S]*?)<\/li>/g, (item, html, at) => {
      const line = lineAt(text, start + at);
      rows.push({ line, end: line + item.split('\n').length - 1, ...homeRow(html) });
      for (const [label] of item.matchAll(LABEL)) rows.push({ line, unread: label });
      return item.replace(/[^\n]/g, ' ');
    });
    if (rest.trim()) rows.push({ line: lineAt(text, start + rest.search(/\S/)), unread: squeeze(rest) });
  }
  return rows;
}

const keyOf = (prop) => prop.name?.getText();
const isText = (prop) => ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer);

function sharedMemoryRow(element, lineOf) {
  const props = (element.properties ?? []).filter((prop) => keyOf(prop) !== 'href');
  const [name, gets] = ['name', 'gets'].map((key) => props.find((prop) => keyOf(prop) === key && isText(prop)));
  if (!name) return [{ line: lineOf(element), unread: squeeze(element.getText()) }];
  const row = { line: lineOf(name), wordsLine: lineOf(gets ?? name), end: lineOf(element.getLastToken()) };
  return [
    { ...row, name: name.initializer.text, words: gets?.initializer.text ?? '' },
    ...props
      .filter((prop) => prop !== name && prop !== gets)
      .map((prop) => ({ line: lineOf(prop), unread: squeeze(prop.getText()) })),
  ];
}

function sharedMemoryRows(page) {
  const [, code] = /^---\n([\s\S]*?)\n---/.exec(page) ?? [];
  const file = ts.createSourceFile('page.ts', code ?? '', ts.ScriptTarget.Latest, true);
  // The frontmatter starts on the second line of the page.
  const lineOf = (node) => file.getLineAndCharacterOfPosition(node.getStart()).line + 2;
  const list = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((declared) => declared.name.getText() === 'agents');
  if (!list?.initializer || !ts.isArrayLiteralExpression(list.initializer)) return [];
  return list.initializer.elements.flatMap((element) => sharedMemoryRow(element, lineOf));
}

function readmeRows(readme) {
  const names = worksWithNames(readme);
  const start = readme.search(/^Works with:/m);
  return names.map((name) => ({ line: lineAt(readme, Math.max(start, readme.indexOf(name, start))), name, words: '' }));
}

const SOURCES = [
  ['website/src/pages/index.astro', homeRows],
  ['website/src/pages/shared-memory.astro', sharedMemoryRows],
  ['README.md', readmeRows],
];

function checkWords(report, at, entry, words) {
  for (const sentence of words.split(/(?<=[.!?])\s+(?=[^a-z])/).filter(Boolean)) {
    if (NEGATION.test(sentence)) {
      report.unread.push(`${at}: ${quote(sentence)}`);
      continue;
    }
    const commands = sentence.match(COMMAND) ?? [];
    let rest = sentence.replace(COMMAND, ' ');
    for (const [phrase, { need, gap }] of PHRASES) {
      rest = rest.replace(phrase, (words) => {
        const missing = gap(entry, sentence);
        report.readCount++;
        if (missing) report.over.push(`${at}: ${quote(words)} needs ${need}, and entry ${entry.id} ${missing}`);
        return ' ';
      });
    }
    const left = squeeze([rest.replace(LINKING, ' ').replace(/[^\p{L}\p{N}-]+/gu, ' '), ...commands].join(' '));
    if (left) report.unread.push(`${at}: ${quote(left)}${left === sentence ? '' : ` in ${quote(sentence)}`}`);
  }
}

const namesIn = (row) => row.name?.split(/\s*,\s*(?:and\s+)?|\s+(?:and|\+)\s+/) ?? [];

function checkRow(report, rel, row, byName) {
  const at = `${rel}:${row.line}`;
  const wordsAt = `${rel}:${row.wordsLine ?? row.line}`;
  if (row.name === undefined) {
    report.unread.push(`${at} ${quote(row.unread)}`);
    return;
  }
  for (const name of namesIn(row)) {
    const entry = byName.get(name.toLowerCase());
    if (NO_NAME.test(name)) {
      report.unread.push(`${at} ${quote(name)}`);
    } else {
      report.readCount++;
      if (!entry) report.over.push(`${at} ${name}: no inventory entry has this name`);
      if (entry?.integration.includes('none')) {
        report.over.push(`${at} ${name}: entry ${entry.id} has integration none`);
      }
    }
    if (entry) checkWords(report, `${wordsAt} ${name}`, entry, row.words);
    else if (row.words) report.unread.push(`${wordsAt} ${name}: ${quote(row.words)}`);
  }
}

/** Whole-word matches of the names that hold a capital letter: "cursor" is a CSS word too. */
function namesPattern(names) {
  const words = [...names].filter((name) => /[A-Z]/.test(name)).map((name) => name.replace(/[^\w ]/g, '\\$&'));
  return new RegExp(`(?<![\\w-])(?:${words.join('|')})(?![\\w-])`);
}

/**
 * What the site and the README claim about agents, held against the inventory entries.
 * @param {{ read: (rel: string) => string, websiteFiles: string[], entries: object[] }} tree
 * @returns {{ readCount: number, over: string[], unread: string[], otherLines: number }}
 */
export function agentClaims({ read, websiteFiles, entries }) {
  const named = entries.flatMap((entry) => (entry.names ?? []).map((name) => [name, entry]));
  const byName = new Map(named.map(([name, entry]) => [name.toLowerCase(), entry]));
  const names = new Set(named.map(([name]) => name));
  const report = { readCount: 0, over: [], unread: [], otherLines: 0 };
  const seen = new Set();
  for (const [rel, rowsOf] of SOURCES) {
    try {
      const rows = rowsOf(read(rel).replaceAll('\r\n', '\n'));
      if (!rows.length) throw new Error('no agent row found');
      for (const row of rows) {
        checkRow(report, rel, row, byName);
        for (const name of namesIn(row).filter((name) => !NO_NAME.test(name))) names.add(name);
        for (let line = row.line; line <= (row.end ?? row.line); line++) seen.add(`${rel}:${line}`);
      }
    } catch (err) {
      report.unread.push(`${rel}: ${err.message}`);
    }
  }
  const agent = namesPattern(names);
  for (const rel of websiteFiles) {
    const lines = read(rel).split('\n');
    report.otherLines += lines.filter((line, i) => agent.test(line) && !seen.has(`${rel}:${i + 1}`)).length;
  }
  return report;
}
