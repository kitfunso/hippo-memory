import { expect, it } from 'vitest';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { initStore } from '../../src/entry/testing.js';
import { legacyStore, savedOrigins } from '../_helpers/moved-global.js';

it('the testing kit initStore passes its options on: a read-only runtime imports no legacy row', () => {
  const { root } = legacyStore('kit-init-options', 'github.com/acme/kit-init');
  initStore(root, { runtime: new StoreRuntime({ readOnly: true }) });
  expect(savedOrigins(root)).toHaveLength(0);
  initStore(root);
  expect(savedOrigins(root)).toHaveLength(1);
});
