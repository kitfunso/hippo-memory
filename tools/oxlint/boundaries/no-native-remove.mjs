// Plain JS with JSDoc types so the plugin loads on the package's Node floor, which cannot strip types.
import { defineRule } from '@oxlint/plugins';

import { isNamed } from './nodes.mjs';

/** @typedef {import('@oxlint/plugins').ESTree.Node} Node */

/** Both run in native code that reads a Windows path in the wrong letters; Node 24.14 mends it. */
const NATIVE = ['rmSync', 'cpSync'];

/**
 * @param {Node | null | undefined} node
 * @returns {boolean}
 */
const isNative = (node) => NATIVE.some((name) => isNamed(node, name));

export const noNativeRemoveRule = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow the fs calls that leave a Windows path with a letter outside ASCII.' },
    messages: {
      native:
        'On Windows this call reports success and leaves a path with a letter outside ASCII. Use removeFile from src/host/atomic-write.ts, fs.promises.rm for a folder, or copyFileSync.',
    },
  },
  createOnce(context) {
    /** @param {Node} node */
    const report = (node) => context.report({ node, messageId: 'native' });
    return {
      MemberExpression: (node) => {
        if (isNative(node.property)) report(node);
      },
      'ImportDeclaration[source.value=/^(node:)?fs$/] ImportSpecifier': (node) => {
        if (isNative(node.imported)) report(node);
      },
      "CallExpression[callee.property.name='rmdirSync'][arguments.length>1]": report,
    };
  },
});
