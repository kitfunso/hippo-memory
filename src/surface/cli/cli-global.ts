import { hippoHomeDir } from '../../host/agent-homes.js';
import { realpathOfNearest } from '../../host/real-path.js';

let commandGlobal: string | undefined;

function resolvedHome(): string {
  return realpathOfNearest(hippoHomeDir());
}

export function cliGlobalRoot(): string {
  return commandGlobal ?? resolvedHome();
}

export function pinCliGlobalRoot(): () => void {
  commandGlobal = resolvedHome();
  return () => {
    commandGlobal = undefined;
  };
}
