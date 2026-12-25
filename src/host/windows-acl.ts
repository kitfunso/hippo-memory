// Node's chmod cannot set an owner-only mode on Windows, so the system's icacls does it.
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import * as path from 'node:path';
import { errorFields, log } from '../base/util/log.js';

const ICACLS_TIMEOUT_MS = 10_000;

/** Removes every inherited grant from a file this process just created, which has no explicit
 * grants, and leaves the current user as its only holder; `systemRoot` is the SystemRoot folder. A
 * refusal logs a warn, since the file stays as private as its folder; the warn names `shown`, the
 * file that stays when `file` is a temp name. */
export function restrictToCurrentUser(
  file: string,
  systemRoot: string | undefined,
  domain?: string,
  shown = file,
): void {
  const { username } = userInfo();
  // Windows maps no bare name to an Entra account, and no domain name to a service account.
  const names = domain ? [username, `${domain}\\${username}`] : [username];
  const user = names[names.length - 1];
  const fix = `run icacls "${shown}" /inheritance:r /grant:r "${user}:F"`;
  // By full path: Windows looks for a bare name in the working folder first, which may be a repo.
  if (systemRoot === undefined || !path.win32.isAbsolute(systemRoot)) {
    log.warn(`could not limit ${shown} to ${user}: SystemRoot is not an absolute path; ${fix}`);
    return;
  }
  const icacls = path.win32.join(systemRoot, 'System32', 'icacls.exe');
  for (const name of names) {
    try {
      execFileSync(icacls, [file, '/inheritance:r', '/grant:r', `${name}:F`], {
        stdio: 'pipe',
        windowsHide: true,
        timeout: ICACLS_TIMEOUT_MS,
      });
      return;
    } catch (err) {
      if (name === user) log.warn(`could not limit ${shown} to ${user}; ${fix}`, errorFields(err));
    }
  }
}
