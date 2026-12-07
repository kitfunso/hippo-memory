import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DISABLE = /^[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?:\s([\s\S]*))?$/;

const SPACE = /\s/;

function isSpace(ch) {
  return ch !== undefined && SPACE.test(ch);
}

function ruleNames(text) {
  const names = [];
  let name = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === '-' && (next === '-' || (isSpace(text[index - 1]) && isSpace(next)))) break;
    if (ch === ',' || isSpace(ch)) {
      if (name !== '') names.push(name);
      name = '';
    } else {
      name += ch;
    }
  }
  if (name !== '') names.push(name);
  return names;
}

export function disabledRules(text) {
  const match = DISABLE.exec(text);
  if (match === null) return undefined;
  const names = ruleNames(match[1] ?? '');
  return names.length > 0 ? names : ['all'];
}

const recordRule = {
  meta: { type: 'problem', schema: [{ type: 'object', properties: { out: { type: 'string' } } }] },
  create(context) {
    return {
      Program() {
        const directives = context.sourceCode
          .getAllComments()
          .map((comment) => disabledRules(comment.value))
          .filter((names) => names !== undefined);
        if (directives.length === 0) return;
        const block = `${randomUUID()}.json`;
        writeFileSync(join(context.options[0].out, block), JSON.stringify({ file: context.filename, directives }));
      },
    };
  },
};

export default { meta: { name: 'directives' }, rules: { record: recordRule } };
