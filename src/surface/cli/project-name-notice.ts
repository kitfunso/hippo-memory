// One line, once for each folder, when its project file and its origin remote name two projects.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode, errorFields, log } from '../../base/util/log.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { resolveProjectIdentity } from '../../host/project-identity.js';
import { originRemoteId, PROJECT_FILE, projectFileId } from '../../host/project-remote.js';

/** Tells whoever saved a note from `folder` under which name it went, if the remote says another. */
export function noteProjectNames(folder: string, globalRoot: string): void {
  const { root } = resolveProjectIdentity(folder);
  const remote = originRemoteId(root);
  const id = remote === null ? null : projectFileId(root);
  if (remote === null || id === null || remote.endsWith(`/${id}`)) return;
  // The names are in the key, so a file or a remote that changes is told again.
  const key = createHash('sha256').update([root, id, remote].join('\0')).digest('hex').slice(0, 16);
  const shown = path.join(globalRoot, 'project-names-shown');
  try {
    fs.mkdirSync(shown, PRIVATE_DIR);
    fs.writeFileSync(path.join(shown, key), '', { flag: 'wx' });
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return;
    log.warn('could not record the project name notice', errorFields(err));
  }
  console.error(
    `hippo: notes from this folder are saved as project "${id}", the id in its ${PROJECT_FILE}, ` +
      `but its origin remote is ${remote}. If the id is wrong, change or remove that file.`,
  );
}
