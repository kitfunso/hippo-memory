// A CLI store's nearest-row read, handed to the `hippo serve` on the same store: its vector graph
// answers in milliseconds where this process would score every stored vector.
import { isJsonString, type JsonValue } from '../../base/util/json.js';
import { errorFields, log } from '../../base/util/log.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import type { RecallScopeFilter } from '../../base/scope/recall-scope.js';
import type { NearestIdsAsk, VectorCandidateSpec } from '../../base/ports/store/vectors.js';
import { detectServer, storeFolderId, type ServerInfo } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import { nearestIds } from './client.js';
import { askLoopback } from './loopback-http.js';
import { answeredServer } from './server-query-vector.js';

// A graph read takes milliseconds (docs/ARCHITECTURE.md), so a later reply means a stalled server,
// and the scan after it still fits the 5 s hook budget.
const NEAREST_TIMEOUT_MS = 1000;

export function serverNearestAsk(hippoRoot: string): NearestIdsAsk {
  return async (queryVector, spec) => {
    const wire = wireSpec(spec);
    const known = answeredServer(hippoRoot);
    // A server that just gave no vector could cost this process a second wait.
    if (wire === undefined || known === null) return undefined;
    try {
      const body = { store: storeFolderId(hippoRoot), vector: [...queryVector], spec: wire };
      const key = callerKey(hippoRoot);
      if (known !== undefined) return await idsFrom(known, key, body);
      const info = await detectServer(hippoRoot);
      if (info === null) return undefined;
      return await nearestIds(info.url, key, body, NEAREST_TIMEOUT_MS);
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

async function idsFrom(
  info: ServerInfo,
  key: string | undefined,
  body: JsonValue,
): Promise<string[]> {
  const route = '/v1/vectors/nearest';
  const { ids } = await askLoopback(info, route, { key, body, timeoutMs: NEAREST_TIMEOUT_MS });
  if (!Array.isArray(ids) || !ids.every(isJsonString)) throw new Error(`${route} gave no ids`);
  return ids;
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
