// How the local tool server keeps a note for one person: it has no key, so the home store is the place.
import type { InfraPorts } from '../../base/ports/infra.js';
import { isGlobalStoreRoot } from '../../host/project-identity.js';
import { askedPrivateIn, markPrivateChat } from '../../host/private-chat.js';
import type { OwnNotes } from '../mcp/protocol.js';
import { cliApiContext } from './api-context.js';
import { hostSessionId } from './hook-runtime.js';
import { NO_PLACE_LINE, privateStoreRoot } from './private-store.js';
import { workingFolder } from './shared.js';

interface LocalCall {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly infra: InfraPorts;
}

export function ownNotes(call: LocalCall): OwnNotes {
  const { hippoRoot, tenantId, infra } = call;
  return {
    asked: (sinceMs) => !isGlobalStoreRoot(hippoRoot) && askedPrivateIn(hippoRoot, sinceMs),
    noteAsk: () => {
      // Not the chat: after `/clear` a server still has the id of the chat before. The save worker finds the
      // call in the chat itself.
      markPrivateChat(`tool-${process.pid}`, hippoRoot);
    },
    sessionId: hostSessionId(),
    place() {
      const home = privateStoreRoot(hippoRoot);
      if (home === null) return NO_PLACE_LINE;
      const project = infra.machine.globalOrigin(workingFolder(call));
      return { ctx: cliApiContext(home, tenantId), project };
    },
  };
}
