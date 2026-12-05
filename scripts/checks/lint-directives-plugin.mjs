import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DISABLE = /^[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?:\s([\s\S]*))?$/;

export function disabledRules(text) {
  const match = DISABLE.exec(text);
  if (match === null) return undefined;
  const names = (match[1] ?? '')
    .split('--')[0]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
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
        const name = `${createHash('sha1').update(context.filename).digest('hex')}.json`;
        writeFileSync(join(context.options[0].out, name), JSON.stringify({ file: context.filename, directives }));
      },
    };
  },
};

export default { meta: { name: 'directives' }, rules: { record: recordRule } };
