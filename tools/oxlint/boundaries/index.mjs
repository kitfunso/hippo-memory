// Plain JS with JSDoc types so the plugin loads on the package's Node floor, which cannot strip types.
import { eslintCompatPlugin } from '@oxlint/plugins';

import { maxSignatureParamsRule } from './max-signature-params.mjs';
import { noAdapterNameRule } from './no-adapter-name.mjs';
import { noAmbientClockRule } from './no-ambient-clock.mjs';
import { noEnvWriteRule } from './no-env-write.mjs';
import { noHandFailRule } from './no-hand-fail.mjs';
import { noHandFlagReadRule } from './no-hand-flag-read.mjs';
import { noHandTransactionRule } from './no-hand-transaction.mjs';
import { noNativeRemoveRule } from './no-native-remove.mjs';
import { noRecallLedgerLabelRule } from './no-recall-ledger-label.mjs';
import { noStoreBranchRule } from './no-store-branch.mjs';
import { noTwinFunctionRule } from './no-twin-function.mjs';

/** Rules that read a node's shape, which no built-in oxlint rule does; .dependency-cruiser.cjs holds
 * the import rules, and .oxlintrc.json scopes each rule to its folders. */
const boundariesPlugin = eslintCompatPlugin({
  meta: { name: 'boundaries' },
  rules: {
    'max-signature-params': maxSignatureParamsRule,
    'no-adapter-name': noAdapterNameRule,
    'no-ambient-clock': noAmbientClockRule,
    'no-env-write': noEnvWriteRule,
    'no-hand-fail': noHandFailRule,
    'no-hand-flag-read': noHandFlagReadRule,
    'no-hand-transaction': noHandTransactionRule,
    'no-native-remove': noNativeRemoveRule,
    'no-recall-ledger-label': noRecallLedgerLabelRule,
    'no-store-branch': noStoreBranchRule,
    'no-twin-function': noTwinFunctionRule,
  },
});

export default boundariesPlugin;
