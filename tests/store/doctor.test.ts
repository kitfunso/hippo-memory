/**
 * `hippo doctor`: read-only health report with a fix for every warn or fail.
 * Real stores, real settings files, the built CLI for the exit code.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { createHash } from 'node:crypto';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { runDoctor, formatDoctor, type DoctorCheck } from '../../src/surface/cli/doctor.js';
import { diagnosticsBodies } from '../_helpers/cli-stores.js';
import { installJsonHooks, resolveJsonHookPaths } from '../../src/surface/hooks-install/json-hooks.js';
import type { SpoolFs } from '../../src/infra/spool-files.js';
import { startCompaction } from '../../src/store/sqlite/capture/compactions-record.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { projectNameRepair } from '../../src/api/objects/projects.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import {
  openHippoDb,
  openHippoDbReadOnly,
  closeHippoDb,
  getSchemaVersion,
  getCurrentSchemaVersion,
  setMeta,
} from '../../src/db/index.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { PRIVATE_DIR } from '../../src/host/private-dir.js';

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe('hippo doctor', () => {
  it('fails with a fix when there is no store, and creates nothing', async () => {
    const cwd = tmp('doctor-empty-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.ok).toBe(false);
    const store = r.checks.find((c) => c.id === 'store')!;
    expect(store.status).toBe('fail');
    expect(store.fix).toMatch(/hippo init/);
    expect(existsSync(join(cwd, '.hippo'))).toBe(false);
    expect(existsSync(join(cwd, 'global'))).toBe(false);
  });

  it('names the settings of config.json that hippo does not know, and no other', async () => {
    const cwd = tmp('doctor-config-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    const config = join(cwd, '.hippo', 'config.json');
    const known = { embeddings: { provider: 'local', enabled: false }, physics: { G_query: 0.1 }, sharedStore: false };
    const check = async (settings: JsonObject) => {
      writeFileSync(config, JSON.stringify(settings));
      const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
      return r.checks.find((c) => c.id === 'config');
    };

    expect(await check(known)).toBeUndefined();
    const misspelt = { ...known, dormnat: { enabled: false }, capture: { usermessages: false } };
    expect(await check(misspelt)).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/: dormnat, capture\.usermessages$/),
      fix: expect.stringContaining(config),
    });
  });

  it('passes on a healthy project store and reports hooks, memories and sleep', async () => {
    const cwd = tmp('doctor-ok-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    writeEntry(
      join(cwd, '.hippo'),
      createMemory('the staging deploy needs the VPN to reach the health check', {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      }),
    );
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'hippo context --pinned-only --include-recent 5 --format additional-context',
                },
              ],
            },
          ],
          SessionEnd: [{ hooks: [{ type: 'command', command: 'hippo session-end --log-file x' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'hippo session-end --turn --runtime claude-code' }] }],
          PreCompact: [{ hooks: [{ type: 'command', command: 'hippo pre-compact --log-file x' }] }],
          SessionStart: [
            { matcher: 'compact', hooks: [{ type: 'command', command: 'hippo compact-resume' }] },
            { hooks: [{ type: 'command', command: 'hippo last-sleep --path x' }] },
            { hooks: [{ type: 'command', command: 'hippo session-rules' }] },
          ],
          PostCompact: [{ hooks: [{ type: 'command', command: 'hippo post-compact' }] }],
          PostToolUseFailure: [{ matcher: '.*', hooks: [{ type: 'command', command: 'hippo capture-error' }] }],
          PostToolUse: [
            { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: 'hippo note-written' }] },
          ],
        },
      }),
    );
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.ok).toBe(true);
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(status).toMatchObject({
      node: 'pass',
      store: 'pass',
      schema: 'pass',
      memories: 'info',
      failures: 'info',
      'claude-code': 'pass',
      sleep: 'warn',
    });
    expect(formatDoctor(r)).toContain('fix: hippo sleep');
  });

  it('warns when the failure log table is gone, because the capture-error hook then logs nothing', async () => {
    const cwd = tmp('doctor-failures-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    const db = openHippoDb(join(cwd, '.hippo'));
    db.exec('DROP TABLE failure_log');
    closeHippoDb(db);
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'failures',
      ),
    ).toMatchObject({ status: 'warn' });
  });

  it('counts superseded_by links that name a row of another tenant, which an older schema let in', async () => {
    const cwd = tmp('doctor-supersede-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    const doctor = async (): Promise<DoctorCheck | undefined> =>
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'supersede-links',
      );
    expect(await doctor()).toMatchObject({ status: 'pass' });
    const db = openHippoDb(join(cwd, '.hippo'));
    db.exec('DROP TRIGGER trg_decisions_supersede_tenant_match_insert');
    const decision = db.prepare(
      "INSERT INTO decisions (id, tenant_id, decision_text, superseded_by, created_at) VALUES (?, ?, 'd', ?, 't')",
    );
    decision.run(2, 'other', null);
    decision.run(1, 'default', 2);
    closeHippoDb(db);
    expect(await doctor()).toMatchObject({ status: 'warn', detail: expect.stringContaining('another tenant: 1,') });
  });

  it('names compactions left unfinished for over 10 minutes and points at sleep, ignoring live, finished and closed ones', async () => {
    const cwd = tmp('doctor-compactions-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const hippoRoot = join(cwd, '.hippo');
    initTestStore(hippoRoot);
    const now = new Date('2026-09-29T12:00:00.000Z');
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test', now })).checks.find(
        (c) => c.id === 'compactions',
      ),
    ).toMatchObject({ status: 'pass', detail: '0 compactions recorded, none stuck' });

    const ago = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
    const db = openHippoDb(hippoRoot);
    const begin = (session: string, at: Date, transcript: string | null = '/t.jsonl'): string =>
      startCompaction(
        db,
        'default',
        { sessionId: session, originProject: '', trigger: 'auto', cwd: null, transcriptPath: transcript },
        at,
      );
    begin('started-stuck', ago(20));
    begin('started-live', ago(2));
    begin('started-transcript-gone', ago(40 * 24 * 60));
    begin('started-no-transcript', ago(20), null);
    const summarizedStuck = begin('summarised-stuck', ago(30));
    const summarizedLive = begin('summarised-live', ago(30));
    const callers = begin('summarised-by-a-caller', ago(30));
    const finished = begin('finished', ago(30));
    const closed = begin('closed-no-summary', ago(30));
    const setStatus = db.prepare(`UPDATE compactions SET status = ?, summarised_at = ? WHERE id = ?`);
    setStatus.run('summarised', ago(20).toISOString(), summarizedStuck);
    setStatus.run('summarised', ago(3).toISOString(), summarizedLive);
    setStatus.run('summarised', ago(20).toISOString(), callers);
    db.prepare(`UPDATE compactions SET request_id = 'r1' WHERE id = ?`).run(callers);
    setStatus.run('done', ago(20).toISOString(), finished);
    setStatus.run('no-summary', ago(20).toISOString(), closed);
    closeHippoDb(db);

    const report = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test', now });
    const check = report.checks.find((c) => c.id === 'compactions')!;
    expect(check).toMatchObject({ status: 'warn', fix: expect.stringContaining('hippo sleep') });
    expect(check.detail).toBe(
      '2 compactions unfinished after 10 minutes (1 with a summary whose memories are not saved yet, 1 with no summary yet)',
    );
  });

  describe('compaction spool counts', async () => {
    const now = new Date('2026-09-29T12:00:00.000Z');
    const ago = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
    const stamp = (at: Date): string => String(at.getTime()).padStart(13, '0');
    interface SpoolStore {
      cwd: string;
      hippoRoot: string;
      spoolAt: (name: string, mtime: Date) => void;
    }
    const setup = (prefix: string): SpoolStore => {
      const cwd = tmp(prefix);
      vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
      const hippoRoot = join(cwd, '.hippo');
      initTestStore(hippoRoot);
      const spoolAt = (name: string, mtime: Date): void => {
        mkdirSync(join(hippoRoot, 'compactions-spool'), { recursive: true });
        const file = join(hippoRoot, 'compactions-spool', name);
        writeFileSync(file, '{}');
        utimesSync(file, mtime, mtime);
      };
      return { cwd, hippoRoot, spoolAt };
    };
    const compactions = async (cwd: string, spoolFs?: SpoolFs) => {
      const opts = { diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test', now, spoolFs };
      const report = await runDoctor(opts);
      return report.checks.find((c) => c.id === 'compactions')!;
    };

    it('adds waiting, stale and .bad spool counts to unfinished compactions', async () => {
      const { cwd, hippoRoot, spoolAt } = setup('doctor-spool-');
      const db = openHippoDb(hippoRoot);
      const begin = (session: string): string =>
        startCompaction(
          db,
          'default',
          { sessionId: session, originProject: '', trigger: 'auto', cwd: null, transcriptPath: '/t.jsonl' },
          ago(30),
        );
      begin('started-stuck');
      db.prepare(`UPDATE compactions SET status = 'summarised', summarised_at = ? WHERE id = ?`).run(
        ago(20).toISOString(),
        begin('summarised-stuck'),
      );
      closeHippoDb(db);
      spoolAt(`${stamp(ago(20))}-aaaaaaa1.a0.json`, ago(1));
      spoolAt('s1-1.json', ago(20));
      spoolAt(`${stamp(ago(2))}-aaaaaaa2.a0.json`, ago(20));
      spoolAt('s2-1.json', ago(2));
      spoolAt(`${stamp(ago(30))}-bbbbbbb1.a1.claim-${stamp(ago(20))}`, ago(1));
      spoolAt(`${stamp(ago(30))}-bbbbbbb2.a0.claim-${stamp(ago(2))}`, ago(20));
      spoolAt('s3-1.json.claimed', ago(2));
      spoolAt(`${stamp(ago(30))}-ccccccc1.a0.json.tmp`, ago(20));
      spoolAt(`${stamp(ago(30))}-ccccccc2.a0.json.tmp`, ago(2));
      spoolAt(`${stamp(ago(30))}-ddddddd1.failed.bad`, ago(2));
      spoolAt('s4-1.json.bad', ago(2));
      spoolAt('replay.lock.db', ago(20));

      const check = await compactions(cwd);
      expect(check.status).toBe('warn');
      expect(check.detail).toBe(
        '2 compactions unfinished after 10 minutes (1 with a summary whose memories are not saved yet, 1 with no summary yet); spool: 2 waiting, 2 left by a replay that stopped, 2 .bad',
      );
      expect(check.fix).toMatch(
        /^hippo sleep {3}\(replays them\); open the \.bad files in .+[\\/]\.hippo[\\/]compactions-spool, save what you still need with hippo remember, then delete them$/,
      );
    });

    it('warns on .bad spool files alone', async () => {
      const { cwd, spoolAt } = setup('doctor-spool-bad-');
      spoolAt(`${stamp(ago(30))}-ddddddd1.unreadable.bad`, ago(2));
      const check = await compactions(cwd);
      expect(check.status).toBe('warn');
      expect(check.detail).toBe(
        '0 compactions recorded, none stuck in the store; spool: 0 waiting, 0 left by a replay that stopped, 1 .bad',
      );
      expect(check.fix).toContain('.bad files in');
      expect(check.fix).not.toContain('hippo sleep');
    });

    it('a fresh waiting file keeps the check at pass', async () => {
      const { cwd, spoolAt } = setup('doctor-spool-fresh-');
      spoolAt(`${stamp(ago(1))}-aaaaaaa1.a0.json`, ago(1));
      expect(await compactions(cwd)).toMatchObject({ status: 'pass', detail: '0 compactions recorded, none stuck' });
    });

    it('a spool that cannot be listed still shows the database counts', async () => {
      const { cwd, spoolAt } = setup('doctor-spool-unread-');
      spoolAt(`${stamp(ago(30))}-ddddddd1.unreadable.bad`, ago(2));
      const unlistable: SpoolFs = {
        ...fs,
        readdirSync: (dir) => {
          if (dir.endsWith('compactions-spool')) throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
          return fs.readdirSync(dir);
        },
      };
      expect(await compactions(cwd, unlistable)).toMatchObject({
        status: 'warn',
        detail: '0 compactions recorded, none stuck in the store; spool not read: EPERM: simulated',
      });
    });
  });

  it('flags old Node, missing Claude Code hooks, and accepts the plugin instead of hooks', async () => {
    const cwd = tmp('doctor-warn-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{}');
    const r = await runDoctor({
      diagnosticsBodies,
      tenantId: 'default',
      cwd,
      home: cwd,
      version: 'test',
      nodeVersion: '20.11.0',
    });
    expect(r.checks.find((c) => c.id === 'node')!.status).toBe('fail');
    expect(r.checks.find((c) => c.id === 'claude-code')!.fix).toBe('hippo hook install claude-code');
    expect(r.checks.find((c) => c.id === 'memories')!.status).toBe('warn');

    writeFileSync(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'hippo-memory@hippo-memory': true } }),
    );
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'claude-code',
      )!.status,
    ).toBe('pass');

    writeFileSync(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'hippo-memory@hippo-memory': false } }),
    );
    const off = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(off.checks.find((c) => c.id === 'claude-code')!.detail).toContain('no hippo hooks are installed');
  });

  it('names each of the hooks install adds that the settings file lacks', async () => {
    const cwd = tmp('doctor-partial-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(cwd, '.claude'));
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, cwd);
    initTestStore(join(cwd, '.hippo'));
    installJsonHooks('claude-code');
    const file = join(cwd, '.claude', 'settings.json');
    const full = readFileSync(file, 'utf8');
    const graded = async (text: string) => {
      writeFileSync(file, text);
      const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
      return r.checks.find((c) => c.id === 'claude-code')!;
    };
    expect((await graded(full)).status).toBe('pass');
    for (const command of new Set(full.match(/"hippo [a-z-]+/g))) {
      const { status, detail } = await graded(full.replaceAll(command, '"other'));
      expect([status, detail], command).toEqual(['warn', expect.stringContaining('hippo hooks missing for')]);
    }
  });

  it.each([
    ['claude-code', false],
    ['codex', true], // Codex drops `args`, so there the same entry runs only `python`
  ] as const)('counts a prompt hook of the user as the install does: %s', async (target, added) => {
    const cwd = tmp('doctor-own-hook-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(cwd, '.claude'));
    vi.stubEnv('CODEX_HOME', join(cwd, '.codex'));
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, cwd);
    initTestStore(join(cwd, '.hippo'));
    const own = { type: 'command', command: 'python', args: ['/home/me/hooks/hippo_context_cached.py'] };
    const file = resolveJsonHookPaths(target).settings;
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [own] }] } }));
    expect(installJsonHooks(target).installedUserPromptSubmit).toBe(added);
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.checks.find((c) => c.id === target)).toMatchObject({ status: 'pass' });
  });

  it('reads the Claude Code settings from CLAUDE_CONFIG_DIR when it is set, not from <home>/.claude', async () => {
    const cwd = tmp('doctor-config-dir-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    const config = join(cwd, 'elsewhere');
    mkdirSync(config);
    writeFileSync(join(config, 'settings.json'), '{}');
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'claude-code',
      ),
    ).toMatchObject({ status: 'warn', fix: 'hippo hook install claude-code' });
  });

  it('reads a Claude Code settings.json saved with a byte order mark, which install also reads', async () => {
    const cwd = tmp('doctor-bom-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    mkdirSync(join(cwd, '.claude'));
    const commands = [
      'hippo context --pinned-only',
      'hippo session-rules',
      'hippo last-sleep',
      'hippo session-end',
      'hippo session-end --turn',
      'hippo pre-compact',
      'hippo compact-resume',
      'hippo post-compact',
      'hippo capture-error',
      'hippo note-written',
    ];
    const hooks = { Mixed: commands.map((command) => ({ hooks: [{ type: 'command', command }] })) };
    writeFileSync(join(cwd, '.claude', 'settings.json'), String.fromCodePoint(0xfeff) + JSON.stringify({ hooks }));
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'claude-code',
      )!.status,
    ).toBe('pass');
  });

  it.each([
    ['claude-code', 'end', 'session-end capture and sleep'],
    ['claude-code', 'reply', 'saving what you typed when a reply ends'],
    ['codex', 'reply', 'saving when a reply ends'],
  ] as const)('warns when the %s hooks lack only the %s line', async (target, gone, what) => {
    const cwd = tmp('doctor-reply-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    vi.stubEnv('HOME', cwd);
    vi.stubEnv('USERPROFILE', cwd);
    initTestStore(join(cwd, '.hippo'));
    const { settings } = resolveJsonHookPaths(target);
    installJsonHooks(target);
    const check = async () =>
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === target,
      );
    expect(await check()).toMatchObject({ status: 'pass' });
    const file = JSON.parse(readFileSync(settings, 'utf8'));
    delete file.hooks[gone === 'end' ? 'SessionEnd' : 'Stop'];
    writeFileSync(settings, JSON.stringify(file));
    expect(await check()).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining(what),
      fix: expect.stringContaining(`hippo hook install ${target}`),
    });
  });

  it('exits 1 with --json when a check fails', async () => {
    const cwd = tmp('doctor-cli-');
    const { stdout: out, status } = await runCliAs(['doctor', '--json'], {
      cwd,
      env: { ...process.env, HIPPO_HOME: join(cwd, 'global'), HOME: cwd },
    });
    expect(status).toBe(1);
    expect(JSON.parse(out).checks.find((c: { id: string }) => c.id === 'store').status).toBe('fail');
  });

  it('leaves an older store as it found it', async () => {
    const cwd = tmp('doctor-readonly-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const hippoRoot = join(cwd, '.hippo');
    initTestStore(hippoRoot);
    const seed = openHippoDb(hippoRoot);
    setMeta(seed, 'schema_version', '45');
    seed.exec('DROP TABLE failure_log');
    closeHippoDb(seed); // last close checkpoints the WAL, so hippo.db alone is a stable hash target

    const before = sha256(join(hippoRoot, 'hippo.db'));
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.checks.find((c) => c.id === 'schema')).toMatchObject({
      status: 'info',
      detail: expect.stringContaining(`v${getCurrentSchemaVersion()}`),
    });
    expect(r.checks.find((c) => c.id === 'failures')).toMatchObject({
      status: 'info',
      detail: 'no failure log yet (hippo creates it on the next write)',
    });
    expect(sha256(join(hippoRoot, 'hippo.db'))).toBe(before);

    const check = openHippoDbReadOnly(hippoRoot);
    expect(getSchemaVersion(check)).toBe(45);
    closeHippoDb(check);
  });

  it('reads project tags from an older global store and leaves it as it found it', async () => {
    const cwd = tmp('doctor-readonly-global-');
    const global = join(cwd, 'global');
    vi.stubEnv('HIPPO_HOME', global);
    initTestStore(global);
    const older = getCurrentSchemaVersion() - 1;
    const seed = openHippoDb(global);
    setMeta(seed, 'schema_version', String(older));
    seed.exec(`PRAGMA user_version = ${older}`);
    closeHippoDb(seed);

    const before = sha256(join(global, 'hippo.db'));
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.checks.find((c) => c.id === 'projects')?.status).toBe('pass');
    expect(sha256(join(global, 'hippo.db'))).toBe(before);
    const check = openHippoDbReadOnly(global);
    expect(getSchemaVersion(check)).toBe(older);
    closeHippoDb(check);
  });

  it('flags a bare .hippo folder and creates nothing', async () => {
    const cwd = tmp('doctor-bare-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    mkdirSync(join(cwd, '.hippo'), PRIVATE_DIR);
    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    const store = r.checks.find((c) => c.id === 'store')!;
    expect(store.status).toBe('fail');
    expect(store.detail).toMatch(/\.hippo has no hippo\.db, so hippo commands run here stop at it$/);
    expect(existsSync(join(cwd, '.hippo', 'hippo.db'))).toBe(false);
    expect(r.checks.find((c) => c.id === 'schema')).toBeUndefined();
  });

  it('openHippoDbReadOnly refuses writes', () => {
    const cwd = tmp('doctor-ro-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const hippoRoot = join(cwd, '.hippo');
    initTestStore(hippoRoot);
    const db = openHippoDbReadOnly(hippoRoot);
    expect(() => db.exec('CREATE TABLE x (y)')).toThrow(/readonly/i);
    closeHippoDb(db);
  });

  it('a store that needs a newer binary names the upgrade', async () => {
    const cwd = tmp('doctor-incompat-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const hippoRoot = join(cwd, '.hippo');
    initTestStore(hippoRoot);
    const seed = openHippoDb(hippoRoot);
    setMeta(seed, 'min_compatible_binary', '99.0.0');
    closeHippoDb(seed);

    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.checks.find((c) => c.id === 'schema')).toMatchObject({
      status: 'fail',
      fix: 'npm install -g hippo-memory@latest',
    });
  });

  it('a hippo.db that is not a database is one failed schema check and no other database check', async () => {
    const cwd = tmp('doctor-notdb-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    mkdirSync(join(cwd, '.hippo'), PRIVATE_DIR);
    writeFileSync(join(cwd, '.hippo', 'hippo.db'), 'this file is not a database. '.repeat(400));

    const r = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !['node', 'store', 'claude-code', 'embeddings'].includes(c.id))).toEqual([
      {
        id: 'schema',
        status: 'fail',
        detail: 'cannot open the database: file is not a database',
        fix: 'check file permissions on the .hippo folder',
      },
    ]);
  });

  it.each([
    ["it's $(echo pwned)", false],
    ['r$&echo pwned&d', false],
    ['a"b', false],
    ['a’b', false],
    ['%path%', false],
    ['wow!', false],
    ['a`b', false],
    ['a\\b', false],
    ['a\u0007b', false],
    ['r&d', true],
  ])('gives a command to paste for the project name %j: %s', async (name, isReady) => {
    const cwd = join(tmp('doctor-names-'), 'new-name');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    writeEntry(join(cwd, '.hippo'), { ...createMemory('deploy from the release branch'), originProject: name });
    const { checks } = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    const fix = checks.find((c) => c.id === 'project-name')?.fix;
    const typed = `old name: ${name.replace('\u0007', '?')}   new name: new-name)`;
    expect(fix).toContain(isReady ? `hippo projects merge "${name}" new-name --apply` : typed);
    if (!isReady) {
      expect(fix).toContain('hippo projects merge <old name> <new name> --apply and type the names yourself');
    }
  });

  it('prints the merge command for memories left under an earlier project name, except in a store that several people or projects share', async () => {
    const cwd = join(tmp('doctor-renamed-'), 'new-name');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    writeEntry(join(cwd, '.hippo'), {
      ...createMemory('deploy only from the release branch', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
      originProject: 'old-name',
    });
    const projectName = async (): Promise<DoctorCheck | undefined> =>
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'project-name',
      );

    expect(await projectName()).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('1 of 1 memories here carry the project name old-name'),
      fix: expect.stringContaining('hippo projects merge old-name new-name --apply'),
    });

    writeFileSync(join(cwd, '.hippo', 'config.json'), JSON.stringify({ sharedStore: true }));
    expect(await projectName()).toBeUndefined();
    writeFileSync(join(cwd, '.hippo', 'config.json'), '{}');
    for (const originProject of ['app-two', 'app-three']) {
      writeEntry(join(cwd, '.hippo'), {
        ...createMemory(`a note of ${originProject}`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
        originProject,
      });
    }
    expect(await projectName()).toMatchObject({
      detail:
        '3 of 3 memories here carry 3 other project names: app-three 1, app-two 1, old-name 1; ' +
        'agents in this folder do not get them',
    });
  });

  it.each([
    ['three names', { northwind: 1, contoso: 3, fabrikam: 2 }, 'contoso 3, fabrikam 2, northwind 1'],
    ['more than five', { a: 7, b: 6, c: 5, d: 4, e: 3, f: 2, g: 1 }, 'a 7, b 6, c 5, d 4, e 3, f 2, g 1'],
    ['names with control characters', { 'a\u0007b': 3, 'c\nd': 2, 'e\u202ef': 1 }, 'a?b 3, c?d 2, e?f 1'],
  ])('lists %s from the largest count, with no merge command', async (_name, held, listed) => {
    const cwd = join(tmp('doctor-many-names-'), 'new-name');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    writeEntry(join(cwd, '.hippo'), { ...createMemory('a note of this folder'), originProject: 'new-name' });
    for (const [originProject, count] of Object.entries(held)) {
      for (let i = 0; i < count; i++) {
        writeEntry(join(cwd, '.hippo'), { ...createMemory(`note ${i} of ${originProject}`), originProject });
      }
    }
    const { checks } = await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' });
    const others = Object.values(held).reduce((sum, n) => sum + n, 0);
    expect(checks.find((c) => c.id === 'project-name')).toEqual({
      id: 'project-name',
      status: 'warn',
      detail:
        `${others} of ${others + 1} memories here carry ${Object.keys(held).length} other project names: ` +
        `${listed}; agents in this folder do not get them`,
      fix: 'if one of them is an old name of this folder, see docs/moving-a-project.md',
    });
  });

  it('warns about merged rows the global store tagged user-global by mistake, and passes once repaired', async () => {
    const cwd = tmp('doctor-projects-');
    const global = join(cwd, 'global');
    vi.stubEnv('HIPPO_HOME', global);
    initTestStore(global);
    const parent = {
      ...createMemory('the proj-b deploy needs the staging VPN', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
      originProject: 'proj-b',
    };
    writeEntry(global, parent);
    writeEntry(global, {
      ...createMemory('merged: the proj-b deploy needs the VPN', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
      source: 'consolidation',
      parents: [parent.id],
      originProject: '',
    });

    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'projects',
      ),
    ).toMatchObject({ status: 'warn', fix: expect.stringContaining('hippo projects repair --global') });

    await projectNameRepair(cliApiContext(global, 'default'), { dryRun: false });
    expect(
      (await runDoctor({ diagnosticsBodies, tenantId: 'default', cwd, home: cwd, version: 'test' })).checks.find(
        (c) => c.id === 'projects',
      )!.status,
    ).toBe('pass');
  });
});

describe('doctor embeddings check', () => {
  async function embeddingsOf(embeddingPackage: boolean): Promise<DoctorCheck> {
    const cwd = tmp('doctor-emb-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    const r = await runDoctor({
      diagnosticsBodies,
      tenantId: 'default',
      cwd,
      home: cwd,
      version: 'test',
      embeddingPackage,
    });
    return r.checks.find((c) => c.id === 'embeddings')!;
  }

  it('reports the model as missing when the package is installed but the weights are not on disk', async () => {
    vi.stubEnv('HIPPO_MODEL_CACHE', tmp('doctor-cache-'));
    const c = await embeddingsOf(true);
    expect(c.status).toBe('warn');
    expect(c.detail).toMatch(/Xenova\/all-MiniLM-L6-v2 is not downloaded/);
    expect(c.fix).toBe('hippo embed');
  });

  it('warns when the onnx folder holds no weight file, as an interrupted download leaves it', async () => {
    const cache = tmp('doctor-cache-');
    mkdirSync(join(cache, 'Xenova', 'all-MiniLM-L6-v2', 'onnx'), { recursive: true });
    vi.stubEnv('HIPPO_MODEL_CACHE', cache);
    expect((await embeddingsOf(true)).status).toBe('warn');
  });

  it('gives an info line, not a warn, when an API provider is configured', async () => {
    vi.stubEnv('HIPPO_MODEL_CACHE', tmp('doctor-cache-'));
    const cwd = tmp('doctor-emb-');
    vi.stubEnv('HIPPO_HOME', join(cwd, 'global'));
    initTestStore(join(cwd, '.hippo'));
    writeFileSync(join(cwd, '.hippo', 'config.json'), JSON.stringify({ embeddings: { provider: 'openai' } }));
    const r = await runDoctor({
      diagnosticsBodies,
      tenantId: 'default',
      cwd,
      home: cwd,
      version: 'test',
      embeddingPackage: true,
    });
    const c = r.checks.find((x) => x.id === 'embeddings')!;
    expect(c.status).toBe('info');
    expect(c.detail).toMatch(/openai/);
  });

  it('reports embeddings available once the model files are in the cache', async () => {
    const cache = tmp('doctor-cache-');
    const onnx = join(cache, 'Xenova', 'all-MiniLM-L6-v2', 'onnx');
    mkdirSync(onnx, { recursive: true });
    writeFileSync(join(onnx, 'model_quantized.onnx'), 'weights');
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
      writeFileSync(join(onnx, '..', file), '{}');
    }
    vi.stubEnv('HIPPO_MODEL_CACHE', cache);
    expect(await embeddingsOf(true)).toEqual({
      id: 'embeddings',
      status: 'info',
      detail: 'local embeddings available (hybrid search)',
    });
  });

  it('keeps the info line when the package is missing', async () => {
    const c = await embeddingsOf(false);
    expect(c.status).toBe('info');
    expect(c.detail).toMatch(/not installed/);
  });
});
