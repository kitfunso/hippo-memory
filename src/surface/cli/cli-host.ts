import { hostsByGlobal, type Host } from '../../host/host.js';
import { cliGlobalRoot } from './cli-runtime.js';

const hostFor = hostsByGlobal();

export function cliHost(): Host {
  return hostFor(cliGlobalRoot());
}
