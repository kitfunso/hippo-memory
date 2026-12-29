// What `hippo setup` says of the projects that already stand in the global store.

import { projectNameList, projectSample } from '../../api/objects/projects.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { plural } from '../../base/util/format.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import { isInitialized } from '../../host/project-identity.js';
import { cliApiContext } from './api-context.js';

const SAMPLE_CHARS = 60;

/** Names each project whose notes an agent on this machine can read; prints nothing with none, or
 * when the store cannot be read, since setup's own work is done by then. */
export async function printReadableProjects(globalRoot: string, tenantId: string): Promise<void> {
  if (!isInitialized(globalRoot)) return;
  try {
    await printProjects(globalRoot, tenantId);
  } catch (err) {
    log.warn(`projects not listed: ${errorMessage(err)}`, errorFields(err));
  }
}

async function printProjects(globalRoot: string, tenantId: string): Promise<void> {
  const ctx = cliApiContext(globalRoot, tenantId);
  const projects = (await projectNameList(ctx)).flatMap(({ origin, live }) =>
    origin ? [{ origin, live }] : [],
  );
  if (projects.length === 0) return;
  const lines = projects.map(async ({ origin, live }) => {
    const sample = await projectSample(ctx, origin);
    const line = sample && truncateWithEllipsis(sample.content.replace(/\s+/g, ' '), SAMPLE_CHARS);
    const shown = sample && line ? `, for example: ${framedText(sample.tags, line)}` : '';
    return `  ${origin}  ${plural(live, 'memory', 'memories')}${shown}`;
  });
  console.log('');
  console.log(
    `An agent you set up here can read the notes of ${plural(projects.length, 'project')} in ${globalRoot}:`,
  );
  for (const line of await Promise.all(lines)) console.log(line);
  console.log(
    'To give an agent a store of its own, start it with HIPPO_HOME set to another folder.',
  );
}
