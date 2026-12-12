import type { Host } from '../../host/host.js';
import type { RequestLimits } from '../../base/util/request-scope.js';
import type { RecallPause } from '../../api/claude-hook.js';
import type { HookStores } from '../open-store.js';
import type { RealPath } from '../../host/real-path.js';
import type { SerialQueues } from '../../base/util/serial-queue.js';

export interface PromptHookHost {
  readonly storeDir: string;
  readonly globalRoot: string;
  readonly limits: RequestLimits;
  readonly storesAt: (root: string, limits?: RequestLimits) => HookStores;
  readonly setUp: (root: string) => Promise<void>;
  readonly realPath: RealPath;
  readonly host: Host;
  readonly builtInAuth: boolean;
  readonly recall: RecallPause;
  readonly sessionTurns: SerialQueues<string>;
}
