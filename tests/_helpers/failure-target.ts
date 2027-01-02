import type { FailureTarget } from '../../src/surface/capture/capture-error.js';
import { sqliteStore } from './test-session.js';

export const failureTarget = (hippoRoot: string, tenantId = 'default'): FailureTarget => ({
  tenantId,
  store: sqliteStore(hippoRoot),
});
