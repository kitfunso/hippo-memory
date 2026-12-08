import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isJsonObject, isJsonString, parseJson } from '../../src/base/util/json.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeStore } from '../_helpers/make-root.js';
import { hippoOut, hippoRun, hippoServe } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const DIST_CLI = join(REPO, 'dist', 'cli.js');
const HOOK_ARGS = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
const HOOK_INPUT = JSON.stringify({
  prompt: 'bundle probe',
  hook_event_name: 'UserPromptSubmit',
  session_id: 'bundle-1',
});

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

function homeEnv(base: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HIPPO_HOME: join(base, '.hippo'),
    HOME: base,
    USERPROFILE: base,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    ...extra,
  };
}

function jsonField(text: string, field: string): string {
  const parsed = parseJson(text);
  const value = isJsonObject(parsed) ? parsed[field] : undefined;
  if (!isJsonString(value)) throw new Error(`${field} is not a string in ${text.slice(0, 200)}`);
  return value;
}

function serveStore(label: string) {
  const { base } = makeStore(label);
  const env = homeEnv(base);
  hippoOut(['remember', 'bundle serve fact'], { cwd: base, env });
  const key = jsonField(
    hippoOut(['auth', 'create', '--role', 'admin', '--ttl-days', '1', '--json'], { cwd: base, env }),
    'plaintext',
  );
  const served = hippoServe(['serve', '--port', '0'], { cwd: base, env });
  stops.push(served.stop);
  return { base, served, auth: { authorization: `Bearer ${key}` } };
}

describe('bin/hippo.js from dist/bundle', () => {
  it('prints the same hook block as node dist/cli.js', () => {
    const { base } = makeStore('bundle-hook');
    hippoOut(['remember', 'bundle probe', '--pin', '--global'], { cwd: base, env: homeEnv(base) });
    const twin = makeStore('bundle-hook-dist', { init: false }).base;
    cpSync(base, twin, { recursive: true });

    const viaBin = hippoRun(HOOK_ARGS, { cwd: base, env: homeEnv(base), input: HOOK_INPUT });
    const viaDist = spawnSync(process.execPath, [DIST_CLI, ...HOOK_ARGS], {
      cwd: twin,
      env: homeEnv(twin),
      input: HOOK_INPUT,
      encoding: 'utf8',
    });

    expect([viaBin.status, viaDist.status]).toEqual([0, 0]);
    expect(viaBin.stdout.trim()).not.toBe('');
    expect(viaBin.stdout).toBe(viaDist.stdout);
  });

  it('prints the package.json version in hippo doctor --json', () => {
    const { base } = makeStore('bundle-doctor');
    const doctor = hippoRun(['doctor', '--json'], { cwd: base, env: homeEnv(base) });
    expect(jsonField(doctor.stdout, 'version')).toBe(
      jsonField(readFileSync(join(REPO, 'package.json'), 'utf8'), 'version'),
    );
  });

  it('installs the hermes plugin with hippo hook install hermes', () => {
    const { base } = makeStore('bundle-hermes');
    const hermesHome = join(base, 'hermes');
    mkdirSync(hermesHome);
    const installed = hippoRun(['hook', 'install', 'hermes'], {
      cwd: base,
      env: homeEnv(base, { HERMES_HOME: hermesHome }),
    });
    expect(installed.status).toBe(0);
    expect(existsSync(join(hermesHome, 'plugins', 'hippo', '__init__.py'))).toBe(true);
  });

  it('answers a recall and a sleep from hippo serve', async () => {
    const { served, auth } = serveStore('bundle-serve');
    const url = await served.ready;

    const recall = await fetch(`${url}/v1/memories?q=bundle%20serve`, { headers: auth });
    expect(recall.status).toBe(200);
    expect(await recall.text()).toContain('bundle serve fact');

    const sleep = await fetch(`${url}/v1/sleep`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(sleep.status).toBe(200);
  });

  it('answers GET /api/overview from hippo dashboard', async () => {
    const { base } = makeStore('bundle-dashboard');
    const child: ChildProcess = spawn(process.execPath, [HIPPO_BIN, 'dashboard', '--port', '0'], {
      cwd: base,
      env: homeEnv(base),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    stops.push(async () => {
      const closed = new Promise<void>((done) => child.once('close', () => done()));
      child.kill('SIGKILL');
      await closed;
    });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    await waitFor(() => out.includes('Press Ctrl+C to stop.'), {
      what: `the dashboard banner in ${out}`,
      timeoutMs: 20_000,
    });

    const port = /Hippo Dashboard running at http:\/\/localhost:(\d+)\//.exec(out)?.[1];
    const urlFile = /token from (.+?)\)/.exec(out)?.[1];
    expect(port).toBeDefined();
    expect(urlFile).toBeDefined();
    const ticket = new URL(readFileSync(urlFile ?? '', 'utf8').trim()).searchParams.get('token');
    const overview = await fetch(`http://127.0.0.1:${port}/api/overview?token=${ticket}`);
    expect(overview.status).toBe(200);
    expect(jsonField(await overview.text(), 'generatedAt')).not.toBe('');
  });
});
