// A CLI store's nearest-row read, handed to the `hippo serve` on the same store: its vector graph
// answers in milliseconds where this process would score every stored vector.
import type { JsonValue } from '../../base/util/json.js';
import { envApiKey } from '../../base/util/env.js';
import { errorFields, log } from '../../base/util/log.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import type { RecallScopeFilter } from '../../base/scope/recall-scope.js';
import type { NearestIdsAsk, VectorCandidateSpec } from '../../base/ports/store/vectors.js';
import { detectServer } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import { nearestIds } from './client.js';

// A graph read takes milliseconds (docs/ARCHITECTURE.md), so a later reply means a stalled server,
// and the scan after it still fits the 5 s hook budget.
const NEAREST_TIMEOUT_MS = 1000;

/** The ask a CLI store on `hippoRoot` makes of its server: undefined with no server, and for a
 * read that names no scope while HIPPO_API_KEY is set, which the server answers only to its local
 * key; after one warn line when the server does not answer in time or refuses. */
export function serverNearestAsk(hippoRoot: string): NearestIdsAsk {
  return async (queryVector, spec) => {
    const wire = wireSpec(spec);
    if (wire === undefined) return undefined;
    if (spec.scope === undefined && envApiKey() !== undefined) return undefined;
    try {
      const info = await detectServer(hippoRoot);
      if (info === null) return undefined;
      return await nearestIds(
        info.url,
        callerKey(hippoRoot),
        { vector: queryVector, spec: wire },
        NEAREST_TIMEOUT_MS,
      );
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
