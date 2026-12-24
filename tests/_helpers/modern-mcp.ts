// A request as a client of MCP 2026-07-28 sends it: no handshake, the version and capabilities in `_meta`.
import type { JsonObject } from '../../src/base/util/json.js';

export const MODERN = '2026-07-28';

export function modernRequest(
  id: number,
  method: string,
  params: JsonObject = {},
  capabilities: JsonObject = {},
  version: string = MODERN,
) {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientInfo': { name: 'modern-test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': capabilities,
  };
  return { jsonrpc: '2.0' as const, id, method, params: { ...params, _meta } };
}
