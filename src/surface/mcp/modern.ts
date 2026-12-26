// The newest MCP version has no handshake: each request names its version and the client's
// capabilities in `_meta`. A request that names neither comes from an older client.
import { PACKAGE_VERSION } from '../../base/util/version.js';
import { type JsonValue, isJsonObject, isJsonString } from '../../base/util/json.js';
import {
  errorReply,
  INVALID_PARAMS,
  UNSUPPORTED_VERSION,
  type McpRequest,
  type McpResponse,
} from './json-rpc.js';
import { PROTOCOL_VERSIONS } from './protocol.js';

const META = 'io.modelcontextprotocol/';

export const MODERN_VERSION = '2026-07-28';

export const SERVER_INFO = { name: 'hippo-memory', version: PACKAGE_VERSION };

/** The answer to `server/discover`; the older versions are in it, since a client may know only those. */
export const DISCOVERY = {
  supportedVersions: [MODERN_VERSION, ...PROTOCOL_VERSIONS],
  capabilities: { tools: {} },
};

function metaField(req: McpRequest, name: string): JsonValue | undefined {
  const meta = req.params?._meta;
  return isJsonObject(meta) ? meta[`${META}${name}`] : undefined;
}

/** The version the request names for itself; undefined for an older client. */
export function requestVersion(req: McpRequest): JsonValue | undefined {
  return metaField(req, 'protocolVersion');
}

export function requestCapabilities(req: McpRequest): JsonValue | undefined {
  return metaField(req, 'clientCapabilities');
}

export function unsupportedVersion(id: McpResponse['id'], requested: string): McpResponse {
  const supported = DISCOVERY.supportedVersions;
  return errorReply(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', {
    supported,
    requested,
  });
}

/** Why a request that names its version cannot run, or undefined. */
export function modernRefusal(req: McpRequest): McpResponse | undefined {
  const version = requestVersion(req);
  if (!isJsonString(version) || !isJsonObject(requestCapabilities(req))) {
    const needed = `_meta needs ${META}protocolVersion and ${META}clientCapabilities`;
    return errorReply(req.id, INVALID_PARAMS, needed);
  }
  return version === MODERN_VERSION ? undefined : unsupportedVersion(req.id, version);
}

/** A result with the fields the newest version adds; an error or a reply to an older client is unchanged. */
export function modernReply(req: McpRequest, reply: McpResponse): McpResponse {
  if (requestVersion(req) === undefined || reply.result === undefined) return reply;
  // Never fresh: an upgraded server can list other tools, and nothing tells the client.
  const cache = req.method === 'tools/call' ? {} : { ttlMs: 0, cacheScope: 'private' };
  const _meta = { [`${META}serverInfo`]: SERVER_INFO };
  return { ...reply, result: { resultType: 'complete', ...cache, _meta, ...reply.result } };
}
