import { defineRule } from '@oxlint/plugins';

import { isDotted, isNamed, textOf } from './nodes.mjs';

/** @typedef {import('@oxlint/plugins').ESTree.Node} Node */

const AMBIENT = [
  ['Date', 'now'],
  ['Math', 'random'],
  ['performance', 'now'],
];

const SQL_NOW =
  /\b(date|time|datetime|julianday|unixepoch)\(\s*\)|\b(date|time|datetime|strftime|julianday|unixepoch)\([^)]*'now'|\bCURRENT_(TIMESTAMP|DATE|TIME)\b/i;

/**
 * A name bound to `randomUUID`: `{ randomUUID }` or `{ randomUUID: id }`.
 * @param {Node} property
 * @returns {boolean}
 */
const bindsRandomUuid = (property) =>
  property.type === 'Property' && property.key.type === 'Identifier' && property.key.name === 'randomUUID';

export const noAmbientClockRule = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow a direct clock or random read in core code.' },
    messages: {
      ambient:
        'An instant that a row keeps, or a time compared with stored stamps: the Clock port or handleNow(db). A duration, deadline, poll or cache age: wallMs() in src/base/util/deadline.ts or clock() in src/base/util/write-budget.ts. An id: generateId.',
    },
  },
  createOnce(context) {
    /** @param {Node} node */
    const report = (node) => context.report({ node, messageId: 'ambient' });
    return {
      MemberExpression: (node) => {
        const ambient = AMBIENT.some(([object, property]) => isNamed(node.object, object) && isDotted(node, property));
        if (ambient || isDotted(node, 'randomUUID')) report(node);
      },
      NewExpression: (node) => {
        if (isNamed(node.callee, 'Date') && node.arguments.length === 0) report(node);
      },
      CallExpression: (node) => {
        if (isNamed(node.callee, 'Date')) report(node);
      },
      ImportSpecifier: (node) => {
        const { imported } = node;
        if ((imported.type === 'Identifier' ? imported.name : imported.value) === 'randomUUID') report(node);
      },
      ObjectPattern: (node) => {
        if (node.properties.some(bindsRandomUuid)) report(node);
      },
      Literal: (node) => {
        if (SQL_NOW.test(textOf(node) ?? '')) report(node);
      },
      TemplateElement: (node) => {
        if (SQL_NOW.test(node.value.raw)) report(node);
      },
    };
  },
});
