import { hippoHomeDir } from '../../host/agent-homes.js';
import { realpathOfNearest } from '../../host/real-path.js';

let commandGlobal: string | undefined;

function resolvedHome(): string {
  return realpathOfNearest(hippoHomeDir());
}

export function cliGlobalRoot(): string {
  return commandGlobal ?? resolvedHome();
}

/** Deletes undo files older than 7 days; loaded on first use, and never throws. */
export async function dropOldUndos(): Promise<void> {
  const { dropOldUndoFiles } = await import('../../host/undo-file.js');
  dropOldUndoFiles(cliGlobalRoot(), new Date());
}

export function pinCliGlobalRoot(): () => void {
  commandGlobal = resolvedHome();
  return () => {
    commandGlobal = undefined;
  };
}
