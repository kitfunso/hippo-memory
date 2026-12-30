// The eval and research scripts read a store through recall's own loader and merge rule, so a read
// rule the product adds reaches them too.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadRecallSearchEntries, resolveTenantId } from '../../dist/entry/testing.js';
import { identityText, passesScopeFilterForRecall } from '../../dist/entry/store-kit.js';
import { duplicateKey } from '../../dist/base/util/same-text.js';
import { hippoHomeDir } from '../../dist/host/agent-homes.js';
import { hostOnRealPath } from '../../dist/host/host.js';
import { defaultReach, defaultStore } from '../../dist/surface/open-store.js';
import { getHippoRoot } from '../../dist/host/project-identity.js';
import { realpathOfNearest } from '../../dist/host/real-path.js';

/** The project store, then the global one only when the CLI's own reach rule lets a recall read it. */
function reachedRoots() {
  const projectRoot = getHippoRoot();
  const globalRoot = hippoHomeDir();
  const { global } = defaultReach({
    hippoRoot: projectRoot,
    store: defaultStore(projectRoot, { globalRoot }),
    host: hostOnRealPath(globalRoot),
  });
  return [projectRoot, ...(global ? [global.root] : [])];
}

/**
 * Every row `hippo recall --cross-project` can return from `roots`, first root first: the CLI's tenant,
 * no private, personal, quarantined, archived or superseded row, each folder once by its physical
 * path, and one row per text with the first root's copy kept, as recall keeps a promoted row's
 * local original.
 * @param {string[]} [roots] store folders; the ones a CLI recall reaches from here, by default
 */
export function recallRows(roots = reachedRoots()) {
  const tenantId = resolveTenantId({});
  const seen = new Set();
  const firstCopy = (entry) => {
    const key = duplicateKey(identityText(entry));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  return [...new Set(roots.map(realpathOfNearest))]
    .filter((root) => existsSync(join(root, 'hippo.db')))
    .flatMap((root) => loadRecallSearchEntries(root, '', Number.MAX_SAFE_INTEGER, tenantId, undefined, 'exact', false))
    .filter((entry) => passesScopeFilterForRecall(entry.scope ?? null, undefined) && firstCopy(entry));
}
