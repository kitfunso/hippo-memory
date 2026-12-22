/**
 * Automatic capture on Claude Code hooks: what compaction mines from the
 * transcript, which failed tool calls become error memories, and that both
 * install routes (`hippo init`, `hippo hook install claude-code`) wire the
 * same hooks. Found by running a real Claude Code `/compact` against
 * hippo's hooks (2026-09-24): the compaction mined Claude Code's own
 * boilerplate and missed the user's decision.
 * Real CLI, real stores, real settings files. No mocks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractFromTexts } from '../../src/surface/capture/extract.js';
import { PRE_COMPACT_INSTRUCTION } from '../../src/surface/capture/compaction-record.js';
import { captureToolFailure } from '../../src/surface/capture/capture-error.js';
import { failureTarget } from '../_helpers/failure-target.js';
import { failureSignature } from '../../src/base/records/failure-repeats.js';
import { lessonFromFailure } from '../../src/surface/capture/failure-reading.js';
import { getHippoRoot } from '../../src/host/project-identity.js';
import { installJsonHooks } from '../../src/surface/hooks-install/json-hooks.js';
import { runDoctor } from '../../src/surface/cli/doctor.js';
import { diagnosticsBodies } from '../_helpers/cli-stores.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadActiveTaskSnapshot, loadAllEntries } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

/** A scratch directory and a child environment rooted in it. */
interface Scratch {
  dir: string;
  env: NodeJS.ProcessEnv;
}

function scratch(): Scratch {
  const dir = makeRoot('auto-capture', { init: false });
  const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: path.join(dir, 'global'), HOME: dir, USERPROFILE: dir };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
  return { dir, env };
}
// In process, so coverage sees capture and the compaction hooks.
function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string) {
  return runCliAs(args, { cwd, env, input });
}

describe('transcript mining', () => {
  it('keeps a comma-split decision as one whole sentence', () => {
    expect(
      extractFromTexts(['Decision: we use pnpm, never npm, because the lockfile is pnpm-lock.yaml.']).map(
        (i) => i.content,
      ),
    ).toEqual(['we use pnpm, never npm, because the lockfile is pnpm-lock.yaml']);
  });

  it('SessionEnd capture scrubs a token from a VS Code prompt before it becomes a memory', async () => {
    const { dir, env } = scratch();
    const token = 'ghp_' + 'a'.repeat(36);
    try {
      expect((await run(['init', '--no-hooks', '--no-schedule', '--no-learn'], dir, env)).status).toBe(0);
      const transcript = path.join(dir, 't.jsonl');
      const lines = [
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: `We decided to use the deploy token ${token} for the release bot.` }],
          },
        },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'OK, noted.' }] } },
      ];
      fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const payload = JSON.stringify({
        session_id: 's1',
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: 'SessionEnd',
      });
      expect((await run(['capture', '--last-session'], dir, env, payload)).status).toBe(0);

      const contents = loadAllEntries(getHippoRoot(dir), 'default').map((e) => e.content);
      expect(contents.some((c) => c.includes('deploy token [REDACTED]'))).toBe(true);
      expect(contents.join('\n')).not.toContain(token);
    } finally {
      removeDir(dir);
    }
  });

  it('pre-compact skips Claude Code compact summaries and slash-command lines', async () => {
    const { dir, env } = scratch();
    try {
      expect((await run(['init', '--no-hooks', '--no-schedule', '--no-learn'], dir, env)).status).toBe(0);
      const transcript = path.join(dir, 't.jsonl');
      const lines = [
        {
          type: 'user',
          message: {
            role: 'user',
            content: 'Never run npm install in the billing service; the lockfile is pnpm-lock.yaml.',
          },
        },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'OK.' }] } },
        {
          type: 'user',
          isCompactSummary: true,
          message: {
            role: 'user',
            content:
              'This session is being continued from a previous conversation. Always restart the server after deploys.',
          },
        },
        {
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content:
              '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>',
          },
        },
        { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' } },
        {
          type: 'user',
          message: {
            role: 'user',
            content: '<local-command-stdout>Compacted. Never mind this output.</local-command-stdout>',
          },
        },
      ];
      fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const payload = JSON.stringify({
        session_id: 's1',
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: 'PreCompact',
        trigger: 'manual',
      });
      expect((await run(['pre-compact'], dir, env, payload)).status).toBe(0);

      const hippoRoot = getHippoRoot(dir);
      expect(loadAllEntries(hippoRoot, 'default')).toHaveLength(0);
      const snapshot = loadActiveTaskSnapshot(hippoRoot, 'default');
      expect(snapshot).not.toBeNull();
      expect(snapshot!.task).toMatch(/npm install/);
      expect(snapshot!.summary).toMatch(/npm install/);
      expect(snapshot!.task).not.toMatch(/restart the server|local commands|Never mind this output/i);
      expect(snapshot!.summary).not.toMatch(/restart the server|local commands|Never mind this output/i);
    } finally {
      removeDir(dir);
    }
  });

  it('after compaction the user is told what hippo saved, and the summariser is asked for memories', async () => {
    // PreCompact stdout goes to the summarizing model as instructions; the user's line comes from PostCompact.
    const { dir, env } = scratch();
    try {
      expect((await run(['init', '--no-hooks', '--no-schedule', '--no-learn'], dir, env)).status).toBe(0);
      const logFile = path.join(dir, 'logs', 'pre-compact.log');
      const transcript = path.join(dir, 't.jsonl');
      const lines = [
        {
          type: 'user',
          message: {
            role: 'user',
            content:
              'Fix the flaky login test. Never run npm install in the billing service; the lockfile is pnpm-lock.yaml.',
          },
        },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at the login test now.' }] },
        },
      ];
      fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const compact = (session: string) =>
        run(
          ['pre-compact', '--log-file', logFile],
          dir,
          env,
          JSON.stringify({
            session_id: session,
            transcript_path: transcript,
            cwd: dir,
            hook_event_name: 'PreCompact',
            trigger: 'auto',
          }),
        );
      const summary = (items: string[]) =>
        `<analysis>notes</analysis><summary>1. Work.\n\nMemories for hippo:\n${items.map((i) => `- ${i}`).join('\n')}\n</summary>`;
      const post = (session: string, items: string[]) =>
        run(
          ['post-compact', '--log-file', logFile],
          dir,
          env,
          JSON.stringify({
            session_id: session,
            cwd: dir,
            hook_event_name: 'PostCompact',
            trigger: 'auto',
            compact_summary: summary(items),
          }),
        );

      const pre = await compact('s1');
      expect(pre.status).toBe(0);
      expect(pre.stdout).toBe(`${PRE_COMPACT_INSTRUCTION}\n`);
      const shown = await post('s1', ['The billing service uses pnpm, so npm install is never run there.']);
      expect(shown.status).toBe(0);
      expect(shown.stdout).toBe('Hippo saved 1 memory from this compaction and restored your task snapshot.\n');

      // Another session's snapshot is not claimed.
      expect((await compact('s1')).status).toBe(0);
      expect((await post('s2', ['none'])).stdout).toBe(
        "Hippo kept this compaction's summary; it listed no new memories.\n",
      );
      // No payload, nothing saved, nothing said.
      expect((await run(['post-compact', '--log-file', path.join(dir, 'none', 'x.log')], dir, env, '')).stdout).toBe(
        '',
      );
    } finally {
      removeDir(dir);
    }
  });

  it('a project without its own store compacts into the global store, and resumes from it', async () => {
    const { dir, env } = scratch();
    try {
      const proj = path.join(dir, 'proj');
      fs.mkdirSync(proj);
      expect((await run(['init', '--global', '--no-hooks', '--no-schedule', '--no-learn'], proj, env)).status).toBe(0);
      const transcript = path.join(proj, 't.jsonl');
      fs.writeFileSync(
        transcript,
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Fix the flaky login test in the billing service.' },
        }) + '\n',
      );
      const pre = await run(
        ['pre-compact', '--log-file', path.join(dir, 'logs', 'pc.log')],
        proj,
        env,
        JSON.stringify({
          session_id: 's1',
          transcript_path: transcript,
          cwd: proj,
          hook_event_name: 'PreCompact',
          trigger: 'manual',
        }),
      );
      expect(pre.status).toBe(0);
      expect(fs.existsSync(path.join(proj, '.hippo'))).toBe(false);
      const resume = await run(
        ['compact-resume'],
        proj,
        env,
        JSON.stringify({ session_id: 's1', source: 'compact', cwd: proj }),
      );
      expect(resume.stdout).toContain('Fix the flaky login test');
    } finally {
      removeDir(dir);
    }
  });

  it('with no store anywhere, the compaction hooks create nothing', async () => {
    const { dir, env } = scratch();
    try {
      const transcript = path.join(dir, 't.jsonl');
      fs.writeFileSync(
        transcript,
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the flaky login test.' } }) + '\n',
      );
      expect(
        (
          await run(
            ['pre-compact', '--log-file', path.join(dir, 'logs', 'pc.log')],
            dir,
            env,
            JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: dir }),
          )
        ).status,
      ).toBe(0);
      expect(
        (await run(['compact-resume'], dir, env, JSON.stringify({ session_id: 's1', source: 'compact' }))).status,
      ).toBe(0);
      expect(fs.existsSync(path.join(dir, '.hippo'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'global'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('failed-tool capture', () => {
  it('skips routine failures and keeps real errors', () => {
    const unread = (skip: string) => ({ skip, text: null, detail: null });
    expect(lessonFromFailure({ tool_name: 'Bash', error: 'Interrupted by user', is_interrupt: true })).toEqual(
      unread('skipped-interrupt'),
    );
    const declined = "Edit: The user doesn't want to proceed with this tool use.";
    expect(
      lessonFromFailure({ tool_name: 'Edit', error: "The user doesn't want to proceed with this tool use." }),
    ).toEqual({ skip: 'skipped-routine', rule: 'declined', text: declined, detail: declined });
    expect(lessonFromFailure({ tool_name: 'Grep', error: 'No matches found for pattern foo' })).toMatchObject({
      skip: 'skipped-routine',
      rule: 'no-match',
      text: 'Grep: No matches found for pattern foo',
    });
    expect(lessonFromFailure({ tool_name: 'Glob', error: 'Invalid glob pattern: src/[abc' })).toMatchObject({
      rule: 'search-tool',
    });
    expect(
      lessonFromFailure({
        tool_name: 'Bash',
        tool_input: { command: 'grep -r TODO src' },
        error: 'Exit code 1 (no output)',
      }),
    ).toEqual({
      skip: 'skipped-routine',
      rule: 'quiet-exit',
      text: 'Bash: Exit code 1 (no output)',
      detail: 'Bash grep -r: Exit code 1 (no output)',
    });
    expect(lessonFromFailure('not an object')).toEqual(unread('skipped-invalid'));
    expect(lessonFromFailure({ tool_name: 'Bash', error: 'short' })).toEqual(unread('skipped-invalid'));
    const real = lessonFromFailure({
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      error: "Exit code 1\nError: Cannot find module 'express'",
    });
    expect(real).toEqual({
      text: "Bash: Exit code 1 Error: Cannot find module 'express'",
      detail: "Bash npm test: Exit code 1 Error: Cannot find module 'express'",
    });
  });

  it('reads a command past any leading cd, and tells OS permission errors from declines', () => {
    const bash = (command: string, error: string) =>
      lessonFromFailure({ tool_name: 'Bash', tool_input: { command }, error });
    const broke = 'Exit code 1 Error: Cannot find module express';
    expect(bash('cd /repo && npm test', broke)).toMatchObject({ detail: `Bash npm test: ${broke}` });
    expect(bash('cd /repo; cd sub && npm run build', broke)).toMatchObject({ detail: `Bash npm run: ${broke}` });
    expect(bash('cd /missing', 'cd: /missing: No such file or directory')).toEqual({
      text: 'Bash: cd: /missing: No such file or directory',
      detail: 'Bash cd /missing: cd: /missing: No such file or directory',
    });
    expect(bash('cd /repo && grep -r TODO src', 'Exit code 1 (no output)')).toMatchObject({
      skip: 'skipped-routine',
      rule: 'quiet-exit',
    });
    expect(bash('git push', 'git@github.com: Permission denied (publickey).')).toMatchObject({
      skip: 'skipped-routine',
      rule: 'os-permission',
    });
    expect(
      lessonFromFailure({ tool_name: 'Read', error: "EACCES: permission denied, open '/srv/app/config.json'" }),
    ).toMatchObject({ rule: 'os-permission' });
    expect(lessonFromFailure({ tool_name: 'Bash', error: 'Permission to use Bash has been denied.' })).toMatchObject({
      rule: 'declined',
    });
  });

  const listing = 'Exit code 1\nsrc/a.ts\nsrc/b.ts\n M README.md\n';
  const shell = (error: string, tool = 'Bash') =>
    lessonFromFailure({ tool_name: tool, tool_input: { command: 'ls && npm test' }, error });

  it.each([
    ['a listing and then an error', listing + 'fatal: not a git repository', 'fatal: not a git repository'],
    [
      'a Python traceback',
      'Exit code 1\nTraceback (most recent call last):\n  File "a.py", line 3, in <module>\nValueError: bad shape',
      'ValueError: bad shape',
    ],
    [
      'a node stack with the error in the middle',
      listing + 'Error: boom\n    at run (/srv/app/error.js:12:5)\n    at main (a.js:1:2)',
      'Error: boom at run (/srv/app/error.js:12:5) at main (a.js:1:2)',
    ],
    ['two errors, so the last one', 'Exit code 2\nerror: first\nok\nerror: second', 'error: second'],
    ['a bare AssertionError', listing + 'AssertionError', 'M README.md AssertionError'],
    ['a compiler count', listing + 'Found 1 error in a.py', 'M README.md Found 1 error in a.py'],
    ['an abort', listing + 'Aborted', 'Aborted'],
    ['a kill', listing + 'Terminated', 'Terminated'],
    ['a missing store', listing + 'No hippo store at /srv/x', 'No hippo store at /srv/x'],
  ])('keeps the line that names the error: %s', (_name, error, kept) => {
    const code = error.slice(0, error.indexOf('\n'));
    expect(shell(error)).toEqual({ text: `Bash: ${code} ${kept}`, detail: `Bash ls &&: ${code} ${kept}` });
  });

  it.each([
    [
      1,
      'npm error Missing script: "biuld"\nnpm error A complete log of this run is in: /x.log',
      'npm error Missing script:',
    ],
    [2, "bash: -c: line 1: syntax error near unexpected token '('", 'bash: -c: line 1: syntax error'],
    [2, "bash: eval: line 1: unexpected EOF while looking for matching ''", 'bash: eval: line 1: unexpected EOF'],
    [1, 'CONFLICT (content): Merge conflict in a.ts\nAutomatic merge failed; fix conflicts.', 'CONFLICT (content)'],
    [1, 'Unknown JSON field: "isLatest"\nAvailable fields:\n  url', 'Unknown JSON field'],
    [1, './main.go:3:2: undefined: x', './main.go:3:2: undefined: x'],
    [1, 'cp: missing file operand', 'cp: missing file operand'],
    [1, 'AssertionError: 1 != 2\n----\nRan 1 test\nFAILED (failures=1)', 'AssertionError: 1 != 2'],
    [1, 'a.py:1:8: F401 os imported but unused\nFound 4 errors.', 'a.py:1:8: F401'],
    [1, 'got 3, want 4\nFAIL', 'got 3, want 4'],
    [1, 'a.cs(1,2): error CS1002: ; expected\n    1 Error(s)', 'a.cs(1,2): error CS1002'],
    [
      1,
      'Get-Item : Cannot find path\n    + CategoryInfo : ObjectNotFound\n    + FullyQualifiedErrorId : PathNotFound',
      'Get-Item : Cannot find path',
    ],
    [1, 'The value is odd.\nAt line:1 char:1\n+ $a:\n+ ~~\n    + CategoryInfo : ParserError', 'The value is odd.'],
    [1, '    assert total == 3\nAssertionError', 'assert total == 3 AssertionError'],
    [2, 'make: *** [Makefile:12: main.o] Error 1', 'make: *** [Makefile:12: main.o] Error 1'],
    [1, 'npm error code ELIFECYCLE\nnpm error errno 1', 'npm error code ELIFECYCLE'],
    [139, 'Segmentation fault', 'Segmentation fault'],
    [1, ' Tests  2 failed | 40 passed', 'a.ts Tests 2 failed | 40 passed'],
    [1, "Access to the path 'C:\\x' is denied.", "Access to the path 'C:\\x' is denied."],
    [139, 'loading model', 'loading model'],
  ])('keeps exit %i: %s', (code, output, start) => {
    const { text } = shell(`Exit code ${code}\nsrc/errors/error-handler.ts\nfails=0\n0 errors\nsrc/a.ts\n${output}`);
    expect(text).toContain(start);
    expect(text).not.toContain('error-handler');
  });

  it('gives two cargo failures two texts and two details', () => {
    const cargo = (first: string) =>
      shell(
        `Exit code 101\n${first}\n --> src/main.rs:2:5\nerror: could not compile ${'demo'} (bin) due to 2 previous errors`,
      );
    const one = cargo('error[E0308]: mismatched types');
    const two = cargo('error[E0425]: cannot find value y');
    expect(one.text).not.toBe(two.text);
    expect(one.detail).not.toBe(two.detail);
  });

  it('calls another exit code with no error line quiet too, unless the code is a crash', () => {
    expect(shell(listing.replace('code 1', 'code 2'))).toMatchObject({ rule: 'quiet-exit' });
  });

  it.each(['PowerShell', 'bash'])('reads %s output the same way', (tool) => {
    expect(shell(listing + 'Get-Item : Cannot find path', tool)).toMatchObject({
      text: `${tool}: Exit code 1 Get-Item : Cannot find path`,
    });
  });

  it('gives one detail to the same error after two listings', () => {
    const after = (files: string) => shell(`Exit code 1\n${files}\nerror: boom happened`).detail;
    expect(after('a.ts')).toBe(after('b.ts\nc.ts'));
  });

  it('calls a shell exit with no error line quiet, zero counts included', () => {
    for (const tail of ['done', 'fails=0', '0 errors', 'FAIL: 0']) {
      expect(shell(listing + tail), tail).toMatchObject({ skip: 'skipped-routine', rule: 'quiet-exit' });
    }
  });

  it('leaves a tool that is not a shell as it was', () => {
    const error = 'Exit code 1\nalpha.txt\nerror: boom';
    expect(lessonFromFailure({ tool_name: 'mcp__x__run', error })).toEqual({
      text: 'mcp__x__run: Exit code 1 alpha.txt error: boom',
      detail: 'mcp__x__run: Exit code 1 alpha.txt error: boom',
    });
  });

  it('masks a secret in the picked line, across the length cut and across the line cut', () => {
    const token = 'ghp_' + 'a1'.repeat(18);
    const long = shell(`Exit code 1\nerror: ${'x'.repeat(160)} ${token}`);
    expect(long.text).not.toContain('ghp_');
    expect(long.detail).toContain('[REDACTED]');
    const pem = shell(
      'Exit code 1\n-----BEGIN PRIVATE KEY-----\nerror: MIIEvQIBADAN\n-----END PRIVATE KEY-----\nerror: x',
    );
    expect(pem.detail).not.toContain('MIIEvQ');
  });

  it('stores an unverified error memory once, however often it repeats, and embeds it once', async () => {
    const { dir } = scratch();
    try {
      initTestStore(dir);
      const payload = {
        tool_name: 'Bash',
        tool_input: { command: 'npm run build' },
        error: 'Exit code 2\nsrc/a.ts(12,3): error TS2304: Cannot find name foo',
      };
      const embedded: string[] = [];
      const target = { ...failureTarget(dir), embed: (entry: { id: string }) => embedded.push(entry.id) };
      expect(await captureToolFailure(target, payload)).toBe('stored');
      expect(
        await captureToolFailure(target, {
          ...payload,
          error: 'Exit code 2\nsrc/a.ts(40,9): error TS2304: Cannot find name foo',
        }),
      ).toBe('duplicate');
      const rows = loadAllEntries(dir, 'default');
      expect(rows).toHaveLength(1);
      expect(embedded).toEqual([rows[0]!.id]);
      expect(rows[0]!.tags).toEqual(expect.arrayContaining(['error', 'auto-captured']));
      expect(rows[0]!.confidence).toBe('observed');
      expect(failureSignature('line 12 at 0xdeadbeef')).toBe(failureSignature('line 40 at 0x1234567'));
    } finally {
      removeDir(dir);
    }
  });

  it('hands each lesson it stores to the embedder once, and never a repeat', async () => {
    const { dir } = scratch();
    try {
      initTestStore(dir);
      const embedded: string[] = [];
      const target = { ...failureTarget(dir), embed: (entry: { id: string }) => embedded.push(entry.id) };
      const failures = both(
        both(pick(['npm run build', 'npm test', 'tsc -p .', 'cargo build']), int(1, 99)),
        pick([
          (name: string) => `Error: Cannot find module '${name}'`,
          (name: string) => `error TS2304: Cannot find name ${name}`,
          (name: string) => `ModuleNotFoundError: No module named ${name}`,
        ]),
      );
      let next = 0;
      await forAll(0x2903, 12, failures, async ([[command, code], says]) => {
        const name = `mod${[...String(next++)].map((digit) => 'abcdefghij'[Number(digit)]).join('')}`;
        const payload = { tool_name: 'Bash', tool_input: { command }, error: `Exit code ${code}\n${says(name)}` };
        const before = new Set(loadAllEntries(dir, 'default').map((row) => row.id));
        const outcomes = [await captureToolFailure(target, payload), await captureToolFailure(target, payload)];
        const added = loadAllEntries(dir, 'default').filter((row) => !before.has(row.id));
        expect({ outcomes, embedded: embedded.splice(0) }).toEqual({
          outcomes: ['stored', 'duplicate'],
          embedded: added.map((row) => row.id),
        });
      });
    } finally {
      removeDir(dir);
    }
  });

  it('the hook command never creates a store and always exits 0', async () => {
    const { dir, env } = scratch();
    try {
      const r = await run(
        ['capture-error'],
        dir,
        env,
        JSON.stringify({ tool_name: 'Bash', error: 'Exit code 1\nError: something real broke here' }),
      );
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(dir, '.hippo'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'global'))).toBe(false);
      expect((await run(['capture-error'], dir, env, 'garbage')).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with a store, a payload the hook cannot read still exits 0 and says why on stderr', async () => {
    const { dir, env } = scratch();
    try {
      initTestStore(path.join(dir, '.hippo'));
      const r = await run(['capture-error'], dir, env, '{"tool_name": "Bash", ');
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/\[hippo\] warn: failure capture skipped: \S/);
    } finally {
      removeDir(dir);
    }
  });
});

describe('both install routes wire compaction and failed-tool capture', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeRoot('install-parity', { init: false });
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
  });
  afterEach(() => {
    removeDir(dir);
  });

  it('hippo hook install adds PreCompact and PostToolUseFailure, idempotently', () => {
    const first = installJsonHooks('claude-code');
    expect(first.installedPreCompact).toBe(true);
    expect(first.installedCaptureError).toBe(true);
    expect(first.installedPostCompact).toBe(true);
    expect(installJsonHooks('claude-code').installedCaptureError).toBe(false);
    const settings = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('hippo pre-compact');
    expect(settings).toContain('hippo capture-error');
    expect(settings).toContain('hippo post-compact');
  });

  it('hippo hook install adds the note-written hook once, filtered to memory notes', () => {
    const userGroup = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] };
    const settingsPath = path.join(dir, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [userGroup] } }));

    expect(installJsonHooks('claude-code').installedNoteWritten).toBe(true);
    expect(installJsonHooks('claude-code').installedNoteWritten).toBe(false);

    const groups = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hooks.PostToolUse;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual(userGroup);
    expect(groups[1].matcher).toBe('Edit|Write|MultiEdit');
    const command = `hippo note-written --log-file "${path.join(dir, '.hippo', 'logs', 'note-written.log')}"`;
    expect(groups[1].hooks).toEqual([
      { type: 'command', command, timeout: 10, if: 'Write(//**/projects/*/memory/*.md)' },
      { type: 'command', command, timeout: 10, if: 'Edit(//**/projects/*/memory/*.md)' },
    ]);
  });

  it('re-running hippo init adds hooks a newer hippo introduced even when CLAUDE.md already has the block', async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      HIPPO_HOME: path.join(dir, 'global'),
    };
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Project\n');
    expect((await run(['init', '--no-schedule', '--no-learn'], proj, env)).status).toBe(0);
    // Simulate an install from before PreCompact and PostToolUseFailure existed.
    const settingsPath = path.join(dir, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    delete settings.hooks.PreCompact;
    delete settings.hooks.PostToolUseFailure;
    delete settings.hooks.PostCompact;
    delete settings.hooks.PostToolUse;
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    // An install from before those hooks existed left no record, and a recorded hook that is gone counts as removed by the user.
    fs.rmSync(path.join(dir, '.hippo', 'installed-hooks.json'));
    expect(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8')).toContain('hippo');

    const again = await run(['init', '--no-schedule', '--no-learn'], proj, env);
    expect(again.status).toBe(0);
    const after = fs.readFileSync(settingsPath, 'utf8');
    expect(after).toContain('hippo pre-compact');
    expect(after).toContain('hippo capture-error');
    expect(after).toContain('hippo post-compact');
    expect(after).toContain('hippo note-written');
  });

  it('hippo doctor names the missing hooks', async () => {
    initTestStore(path.join(dir, '.hippo'));
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'hippo context --pinned-only' }] }],
          SessionEnd: [{ hooks: [{ type: 'command', command: 'hippo session-end' }] }],
        },
      }),
    );
    const report = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd: dir, home: dir, version: 't' });
    const check = report.checks.find((c) => c.id === 'claude-code')!;
    expect(check.status).toBe('warn');
    expect(check.detail).toMatch(/compaction snapshot and memories request/);
    expect(check.detail).toMatch(/failed-tool capture/);
    expect(check.detail).toMatch(/importing memory notes/);
    installJsonHooks('claude-code');
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd: dir, home: dir, version: 't' })).checks.find(
        (c) => c.id === 'claude-code',
      )!.status,
    ).toBe('pass');
  });
});
