// The CLI command's store runtime, apart from api-context.ts so cli.ts can end a command without
// loading the verbs' store wiring.
import type { StoreRuntime } from '../open-store.js';
import { envReadOnly } from '../../base/util/env.js';

// One command per process, so its runtime is root state as its session is; between commands a store
// pools nothing.
let commandRuntime: StoreRuntime | undefined;

/** The running command's runtime, which every store it builds holds; undefined outside a
 * command. */
export function cliRuntime(): StoreRuntime | undefined {
  return commandRuntime;
}

export async function runCliCommand<T>(fn: () => Promise<T>): Promise<T> {
  if (commandRuntime !== undefined) return fn();
  const [{ withStoreRuntime }, { pinCliGlobalRoot }] = await Promise.all([
    import('../open-store.js'),
    import('./cli-global.js'),
  ]);
  return withStoreRuntime(
    async (runtime) => {
      commandRuntime = runtime;
      const unpin = pinCliGlobalRoot();
      try {
        return await fn();
      } finally {
        commandRuntime = undefined;
        unpin();
      }
    },
    { readOnly: envReadOnly() },
  );
}
