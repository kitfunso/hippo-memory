// A CLI store's nearest-row read, handed to the `hippo serve` on the same store: its vector graph
// answers in milliseconds where this process would score every stored vector.
import { isJsonString, type JsonValue } from '../../base/util/json.js';
import { errorFields, log } from '../../base/util/log.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import type { RecallScopeFilter } from '../../base/scope/recall-scope.js';
import type { NearestIdsAsk, VectorCandidateSpec } from '../../base/ports/store/vectors.js';
import { detectServer } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import { askLoopback } from '../http/loopback-http.js';
import { answeredServer } from './server-query-vector.js';

// A graph read takes milliseconds (docs/ARCHITECTURE.md), so a later reply means a stalled server,
// and the scan after it still ends well inside the prompt hook's time limit.
const NEAREST_TIMEOUT_MS = 1000;
const ROUTE = '/v1/vectors/nearest';

export function serverNearestAsk(hippoRoot: string): NearestIdsAsk {
  return async (queryVector, spec) => {
    const wire = wireSpec(spec);
    // A server that just failed to answer could cost this process a second wait.
    const known = answeredServer(hippoRoot);
    if (wire === undefined || known === null) return undefined;
    try {
      const info = known ?? (await detectServer(hippoRoot));
      if (info === null) return undefined;
      const { ids } = await askLoopback(info.url, ROUTE, {
        key: callerKey(hippoRoot),
        body: { vector: [...queryVector], spec: wire },
        timeoutMs: NEAREST_TIMEOUT_MS,
      });
      if (!Array.isArray(ids) || !ids.every(isJsonString)) throw new Error(`${ROUTE} gave no ids`);
      return ids;
    } catch (err) {
      log.warn(
        'the hippo server did not answer the nearest-vector read, so this process scans its own store',
        {
          hippoRoot,
          ...errorFields(err),
        },
      );
      return undefined;
    }
  };
}

function wireSpec(spec: VectorCandidateSpec): JsonValue | undefined {
  if (spec.tenantId === ALL_TENANTS) return undefined;
  const { tenantId, includeSuperseded, limit, scope, origin } = spec;
  return {
    tenantId,
    includeSuperseded,
    ...(limit !== undefined && { limit }),
    ...(scope !== undefined && { scope: wireScope(scope) }),
    ...(origin !== undefined && { origin: [origin].flat() }),
  };
}

function wireScope(scope: RecallScopeFilter): JsonValue {
  if (scope.mode !== 'default-deny') return { ...scope };
  const { ownScope } = scope;
  return ownScope === undefined ? { mode: scope.mode } : { mode: scope.mode, ownScope };
}
