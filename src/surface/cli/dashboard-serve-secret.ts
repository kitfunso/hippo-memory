// The secret path `tailscale serve` forwards to: made once, so a restart keeps the serve config valid.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode } from '../../base/util/log.js';
import { ensureKeyGitignored } from '../../host/key-gitignore.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { dashboardStateFile } from './dashboard-banner.js';

const SERVE_SECRET_FILE = 'dashboard.serve-secret';
const SECRET_FORMAT = /^[0-9a-f]{32}$/;

/** The 32 hex chars Tailscale mode puts in the serve path, read from its owner-only file or made and saved there. */
export function readOrMakeServeSecret(
  hippoRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const file = dashboardStateFile(hippoRoot, SERVE_SECRET_FILE, platform);
  fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
  // A store inside a repo must never stage the long-lived secret.
  ensureKeyGitignored(path.dirname(file), SERVE_SECRET_FILE);
  for (;;) {
    try {
      const kept = fs.readFileSync(file, 'utf8').trim();
      if (SECRET_FORMAT.test(kept)) return kept;
      fs.rmSync(file, { force: true });
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    const made = randomBytes(16).toString('hex');
    try {
      // 'wx' leaves a secret another start wrote first alone; the loop then reads that one.
      fs.writeFileSync(file, `${made}\n`, { flag: 'wx', mode: 0o600 });
      return made;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
    }
  }
}
