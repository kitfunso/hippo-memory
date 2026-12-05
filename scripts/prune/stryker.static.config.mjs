import base from './stryker.config.mjs';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  ignoreStatic: false,
  jsonReporter: { fileName: 'reports/prune/mutation-static.json' },
};
