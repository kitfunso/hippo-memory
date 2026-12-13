// The real outside services for a test Context, as a composition root sets them: one reranker registry per test file.
import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { createHost } from '../../src/host/host.js';
import { rootInfra } from '../../src/infra/ports.js';

export const testInfra = rootInfra(() => createHost(hippoHomeDir()));
