// What `hippo dashboard` prints at start, and the one line a port that will not open gets.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { printError } from './output.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { removeFile } from '../../host/atomic-write.js';
import { cliGlobalRoot } from './cli-global.js';
import { DEFAULT_DASHBOARD_PORT } from '../server/defaults.js';

/** On Windows every store shares one folder, so the port keeps the link of a second dashboard apart. */
function dashboardUrlFile(hippoRoot: string, platform: NodeJS.Platform, port: number): string {
  const own = platform !== 'win32' || port === DEFAULT_DASHBOARD_PORT;
  return dashboardStateFile(hippoRoot, own ? 'dashboard.url' : `dashboard-${port}.url`, platform);
}

/** Node ignores a file mode on Windows, so there the file goes under the profile's global hippo
 * folder, which the user profile already makes user-only; elsewhere mode 0600 does the job in
 * the store folder. */
export function dashboardStateFile(
  hippoRoot: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(platform === 'win32' ? cliGlobalRoot() : hippoRoot, name);
}

export interface PrintDashboardBannerOptions {
  readonly hippoRoot: string;
  readonly port: number;
  readonly ticket: string;
  readonly staticRoot: string | null;
  readonly platform?: NodeJS.Platform;
}

/** Writes the URL with its one-time ticket to an owner-only file and prints where it is; a
 * terminal, like a captured log, never shows the ticket, since whoever spends it first can read
 * every memory. */
export function printDashboardBanner({
  hippoRoot,
  port,
  ticket,
  staticRoot,
  platform = process.platform,
}: PrintDashboardBannerOptions): void {
  const file = dashboardUrlFile(hippoRoot, platform, port);
  fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
  // Created fresh, so its mode holds even where an older file had a wider one.
  removeFile(file);
  fs.writeFileSync(file, `http://localhost:${port}/?token=${ticket}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  // The banner is the command's printed result, so it stays on stdout.
  console.log(
    `Hippo Dashboard running at http://localhost:${port}/ (open the URL with its token from ${file})`,
  );
  if (staticRoot !== null) console.log(`Serving React UI from ${staticRoot}`);
  console.log('Press Ctrl+C to stop.');
}

/** A port that will not open is the user's to fix, so it gets one plain line and a failure exit
 * code, not a stack. */
export function reportListenFailure(command: string, port: number, err: Error): void {
  const inUse = 'code' in err && err.code === 'EADDRINUSE';
  printError(
    inUse
      ? `${command}: port ${port} is already in use. ` +
          'Stop the program that holds it, or choose another port with --port <number>.'
      : `${command}: could not listen on port ${port}: ${err.message}. Choose another port with --port <number>.`,
  );
  process.exitCode = 1;
}
