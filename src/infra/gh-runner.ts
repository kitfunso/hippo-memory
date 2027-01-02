// The user's own gh as a child process: the one GhRunner that starts it.
import { execFileSync } from 'node:child_process';
import type { GhRunner } from '../base/ports/gh.js';
import { envCommandDirs, envPathExt, processEnv } from '../base/util/env.js';
import { errorCode, errorMessage } from '../base/util/log.js';
import { directExts, findOnPath } from '../host/command-path.js';

const MAX_LOG_BYTES = 32 * 1024 * 1024;
// No question, no update notice and no colour codes in the JSON.
const QUIET = {
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GH_FORCE_TTY: '',
  NO_COLOR: '1',
  CLICOLOR_FORCE: '0',
};

export const processGh: GhRunner = {
  run(args, { cwd, timeoutMs }) {
    try {
      const file = findOnPath('gh', {
        dirs: envCommandDirs(),
        exts: directExts(process.platform, envPathExt()),
        platform: process.platform,
      });
      if (file === null) return { ok: false, error: 'gh is not on PATH' };
      const stdout = execFileSync(file, [...args], {
        cwd,
        encoding: 'utf8',
        env: { ...processEnv(), ...QUIET },
        // Nothing to answer a question with, and a kill no gh can wait out.
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_LOG_BYTES,
        windowsHide: true,
      });
      return { ok: true, stdout };
    } catch (err) {
      if (errorCode(err) === 'ENOBUFS') return { ok: false, error: 'too large' };
      // gh's own words, which execFileSync holds beside its error.
      const said = err instanceof Error && 'stderr' in err ? String(err.stderr ?? '').trim() : '';
      return { ok: false, error: said || errorMessage(err) };
    }
  },
};
