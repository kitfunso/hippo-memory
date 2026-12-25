import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDailyRunnerCommand,
  buildSchtasksCreateArgs,
  buildWindowsTaskRun,
  quoteInsideWindowsArg,
} from '../../src/surface/cli/scheduler.js';
import { waitFor } from '../_helpers/wait-for.js';

// Cron starts the line with this environment only: no shell profile, so no HIPPO_HOME and no version manager's folder.
describe.skipIf(process.platform === 'win32')('daily runner line under cron', () => {
  const underCron = (line: string): string =>
    execFileSync('/bin/sh', ['-c', line], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf-8' }).trim();

  it('starts the hippo the user has on PATH and hands it a store outside ~/.hippo', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hippo cron ')));
    try {
      const [bin, store, link] = [join(dir, 'v22 bin'), join(dir, 'store'), join(dir, 'shell-link')];
      for (const made of [bin, store]) mkdirSync(made);
      writeFileSync(join(bin, 'hippo'), '#!/bin/sh\necho "$1 in ${HIPPO_HOME-unset}, node $(command -v node)"\n', {
        mode: 0o755,
      });
      symlinkSync(bin, link);
      vi.stubEnv('PATH', `${link}:/usr/bin`);
      const line = buildDailyRunnerCommand(store, 'linux');
      rmSync(link);
      expect(underCron(line)).toBe(`daily-runner in ${store}, node ${realpathSync(process.execPath)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves HIPPO_HOME out for the default store and a folder the crontab line cannot hold', () => {
    // As the installer hands it over: a real path, and macOS reaches its temp folder through a link.
    const store = join(realpathSync(homedir()), '.hippo');
    const line = buildDailyRunnerCommand(store, 'linux', ['/opt/a', '/opt/50%', '/opt/b']);
    expect(line).toBe(`cd "${store}" && PATH="/opt/a:/opt/b:$PATH" hippo daily-runner`);
  });
});

describe('Windows daily task', () => {
  it('runs the runner under a headless console', () => {
    const cmd = buildDailyRunnerCommand('C:/Users/me/.hippo', 'win32');
    expect(buildWindowsTaskRun(cmd)).toBe(`conhost.exe --headless cmd /c ${cmd}`);
    expect(buildSchtasksCreateArgs('t', cmd)).toContain(`conhost.exe --headless cmd /c ${cmd}`);
  });

  it('keeps a quoted command inside one argument when a backslash sits before a quote or the end', () => {
    expect(quoteInsideWindowsArg('cd "C:/a b" && hippo')).toBe('cd \\"C:/a b\\" && hippo');
    expect(quoteInsideWindowsArg('cd "C:\\a\\" && x\\')).toBe('cd \\"C:\\a\\\\\\" && x\\\\');
    expect(quoteInsideWindowsArg('C:\\a\\b')).toBe('C:\\a\\b');
  });

  // It creates and runs a real scheduled task, so only on a throwaway CI machine, never a developer's.
  it.skipIf(process.platform !== 'win32' || !process.env.CI)(
    'creates a task whose quoted && command runs intact',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hippo sched '));
      const name = `hippo-test-headless-${process.pid}`;
      const schtasks = (...args: string[]) => execFileSync('schtasks', args, { encoding: 'utf-8', windowsHide: true });
      let created = false;
      try {
        schtasks(...buildSchtasksCreateArgs(name, `cd /d "${dir}" && echo ran> out.txt`));
        created = true;
        expect(schtasks('/query', '/tn', name, '/xml')).toContain('<Command>conhost.exe</Command>');
        schtasks('/run', '/tn', name);
        const out = join(dir, 'out.txt');
        // echo creates out.txt before it writes the line, so wait for the line, not the name.
        await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').trim() !== '', {
          timeoutMs: 10_000,
          intervalMs: 200,
          what: 'the scheduled task output',
        });
        expect(readFileSync(out, 'utf8').trim()).toBe('ran');
      } finally {
        if (created) schtasks('/delete', '/tn', name, '/f');
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
