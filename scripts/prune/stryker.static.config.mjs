import base from './stryker.config.mjs';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  ignoreStatic: false,
  reporters: [...base.reporters, 'prune-static-guard'],
  jsonReporter: { fileName: 'reports/prune/mutation-static.json' },
};
