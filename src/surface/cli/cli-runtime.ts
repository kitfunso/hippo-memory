// The CLI command's store runtime, apart from api-context.ts so cli.ts can end a command without
// loading the verbs' store wiring.
import type { StoreRuntime } from '../open-store.js';
import { envReadOnly } from '../../base/util/env.js';
import { hippoHomeDir } from '../../host/agent-homes.js';
import { realpathOfNearest } from '../../host/real-path.js';

// One command per process, so its runtime is root state as its session is; between commands a store
// pools nothing.
let commandRuntime: StoreRuntime | undefined;
let commandGlobal: string | undefined;

/** The running command's runtime, which every store it builds holds; undefined outside a
 * command. */
export function cliRuntime(): StoreRuntime | undefined {
  return commandRuntime;
}

function resolvedHome(): string {
  return realpathOfNearest(hippoHomeDir());
}

export function cliGlobalRoot(): string {
  return commandGlobal ?? resolvedHome();
}

export async function runCliCommand<T>(fn: () => Promise<T>): Promise<T> {
  if (commandRuntime !== undefined) return fn();
  const { withStoreRuntime } = await import('../open-store.js');
  return withStoreRuntime(
    async (runtime) => {
      commandRuntime = runtime;
      commandGlobal = resolvedHome();
      try {
        return await fn();
      } finally {
        commandRuntime = undefined;
        commandGlobal = undefined;
      }
    },
    { readOnly: envReadOnly() },
  );
}
