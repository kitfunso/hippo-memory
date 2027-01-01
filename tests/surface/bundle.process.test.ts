import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HOOK_PATH } from '../../scripts/lib/bundle-inputs.mjs';
import { isJsonObject, isJsonString, parseJson } from '../../src/base/util/json.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeStore } from '../_helpers/make-root.js';
import { hippoOut, hippoRun, hippoServe } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const DIST_CLI = join(REPO, 'dist', 'cli.js');
const ROLLDOWN = join(REPO, 'node_modules', 'rolldown', 'bin', 'cli.mjs');
const MISSING_BUILD = 'hippo: the build in dist/bundle is missing or partial. Run npm run build.';
const CACHE_DIR_PROBE = `data:text/javascript,${encodeURIComponent(
  "import { getCompileCacheDir } from 'node:module'; process.on('exit', () => process.stderr.write(`cache-dir=${getCompileCacheDir() ?? ''}\\n`));",
)}`;
const NO_CACHE_ENV = { NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined };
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

function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

function runNode(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
}

function binCheckout(label: string, files: Readonly<Record<string, string>>): string {
  const { base } = makeStore(label, { init: false });
  writeFiles(base, {
    'package.json': readFileSync(join(REPO, 'package.json'), 'utf8'),
    'bin/hippo.js': readFileSync(HIPPO_BIN, 'utf8'),
    ...files,
  });
  return base;
}

function compileCacheDir(env: NodeJS.ProcessEnv): string {
  const run = runNode(['--import', CACHE_DIR_PROBE, HIPPO_BIN, '--version'], REPO, env);
  expect(run.status, run.stderr).toBe(0);
  return /^cache-dir=(.*)$/m.exec(run.stderr)?.[1] ?? `no cache-dir line in ${run.stderr}`;
}

function buildScriptSteps(): string[] {
  const manifest = parseJson(readFileSync(join(REPO, 'package.json'), 'utf8'));
  const scripts = isJsonObject(manifest) ? manifest.scripts : undefined;
  const build = isJsonObject(scripts) ? scripts.build : undefined;
  if (!isJsonString(build)) throw new Error('package.json has no build script');
  return build.split('&&').map((step) => step.trim());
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

  it('runs the hook on the hook half of the bundle alone, for a user with no Codex wrapper', () => {
    const { base } = makeStore('bundle-hook-half');
    const coverage = join(base, 'coverage');
    const env = homeEnv(base, { HIPPO_SKIP_AUTO_INTEGRATIONS: undefined, NODE_V8_COVERAGE: coverage });
    expect(hippoRun(HOOK_ARGS, { cwd: base, env, input: HOOK_INPUT }).status).toBe(0);
    // V8 coverage names every script the process ran.
    const ran = readdirSync(coverage).map((file) => readFileSync(join(coverage, file), 'utf8'));
    const halves = ['core.js', 'rest.js'].filter((half) => ran.some((text) => text.includes(`/dist/bundle/${half}"`)));
    expect(halves).toEqual(['core.js']);
  });

  it('loads the first step of the prompt hook ahead of the store code', () => {
    const chunk = (name: string) => readFileSync(join(REPO, 'dist', 'bundle', `${name}.js`), 'utf8');
    const importsOf = (name: string) => [...chunk(name).matchAll(/ from "\.\/(.+)\.js"/g)].map((found) => found[1]);
    expect(importsOf('prompt-start')).toEqual(['hook-start']);
    expect(importsOf('hook-start')).toEqual(['core']);
    expect(chunk('hook-path')).toContain('dist/surface/open-store.js');
  });

  it('starts the MCP loop only for a verb that serves MCP when HIPPO_MCP_STDIO is set', () => {
    const { base } = makeStore('bundle-mcp-env');
    const ping = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`;
    const run = (verb: string) =>
      hippoRun([verb], { cwd: base, env: homeEnv(base, { HIPPO_MCP_STDIO: '1' }), input: ping, timeout: 15_000 });
    expect(run('conflicts')).toMatchObject({ status: 0, stdout: expect.not.stringContaining('jsonrpc') });
    expect(run('mcp').stdout).toContain('"id":1');
  });

  it('loads no web server, no zip library and no locale table for a verb that uses none', () => {
    const { base } = makeStore('bundle-light');
    const probe = `data:text/javascript,${encodeURIComponent(
      `Intl.Segmenter = class { constructor() { process.stderr.write('loaded a locale\\n'); } };
      process.on('exit', () => {
        const slow = process.moduleLoadList.filter((m) => /^NativeModule (http|https|tls|zlib|dns)$/.test(m));
        process.stderr.write('loaded ' + slow.length + ' of the slow modules\\n');
      });`,
    )}`;
    const run = runNode(['--import', probe, HIPPO_BIN, 'conflicts'], base, homeEnv(base));
    expect({ status: run.status, stderr: run.stderr.match(/^loaded .*$/gm) }).toEqual({
      status: 0,
      stderr: ['loaded 0 of the slow modules'],
    });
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
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    stops.push(async () => {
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
    await waitFor(
      () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`hippo dashboard exited (${child.exitCode ?? child.signalCode}) before its banner: ${out}`);
        }
        return out.includes('Press Ctrl+C to stop.');
      },
      { what: `the dashboard banner in ${out}`, timeoutMs: 20_000 },
    );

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

describe('bin/hippo.js without a full build', () => {
  it.each([
    ['no bundle', {}],
    ['a bundle missing a chunk', { 'dist/bundle/cli.js': "import './core.js';\nexport function runCli() {}\n" }],
  ])('prints one line that names the build for %s', (_label, files) => {
    const base = binCheckout('bin-partial', files);
    const run = runNode([join(base, 'bin', 'hippo.js'), '--help'], base, homeEnv(base));
    expect({ status: run.status, stdout: run.stdout, stderr: run.stderr.trim() }).toEqual({
      status: 1,
      stdout: '',
      stderr: MISSING_BUILD,
    });
  });

  it('rethrows a package the bundle imports that is not installed', () => {
    const base = binCheckout('bin-missing-package', {
      'dist/bundle/cli.js': "import 'hippo-missing-package-probe';\nexport function runCli() {}\n",
    });
    const run = runNode([join(base, 'bin', 'hippo.js'), '--help'], base, homeEnv(base));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Cannot find package 'hippo-missing-package-probe'");
    expect(run.stderr).not.toContain(MISSING_BUILD);
  });
});

describe('the compile cache bin/hippo.js turns on', () => {
  it('uses NODE_COMPILE_CACHE, and stays off under NODE_DISABLE_COMPILE_CACHE or a NODE_COMPILE_CACHE node cannot use, as node does', () => {
    const { base } = makeStore('cache-env', { init: false });
    const chosen = join(base, 'chosen');
    const file = join(base, 'not-a-folder');
    writeFileSync(file, '');
    expect(compileCacheDir(homeEnv(base, { ...NO_CACHE_ENV, NODE_COMPILE_CACHE: chosen }))).toContain(chosen);
    expect(compileCacheDir(homeEnv(base, { ...NO_CACHE_ENV, NODE_DISABLE_COMPILE_CACHE: '1' }))).toBe('');
    expect(compileCacheDir(homeEnv(base, { ...NO_CACHE_ENV, NODE_COMPILE_CACHE: file }))).toBe('');
  });

  it.skipIf(process.platform === 'win32' || !process.allowedNodeEnvironmentFlags.has('--permission'))(
    'starts with the cache off when node may not write the temp folder',
    () => {
      const { base } = makeStore('cache-permission', { init: false });
      const run = runNode(
        ['--permission', '--allow-fs-read=*', HIPPO_BIN, '--version'],
        REPO,
        homeEnv(base, NO_CACHE_ENV),
      );
      expect(run.status, run.stderr).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')('keeps the cache in a folder no other account can open', () => {
    const { base } = makeStore('cache-private', { init: false });
    const tmp = join(base, 'tmp');
    mkdirSync(join(tmp, 'node-compile-cache'), { recursive: true });
    chmodSync(tmp, 0o1777);
    chmodSync(join(tmp, 'node-compile-cache'), 0o777);
    const env = homeEnv(base, { ...NO_CACHE_ENV, TMPDIR: tmp });
    const dir = compileCacheDir(env);
    expect(dir).not.toBe('');
    const top = join(tmp, relative(tmp, dir).split(sep)[0] ?? '');
    const stat = lstatSync(top);
    expect([stat.isDirectory(), stat.uid, stat.mode & 0o077]).toEqual([true, process.getuid?.(), 0]);
    chmodSync(top, 0o777);
    expect(compileCacheDir(env)).toBe('');
  });
});

describe('the bundle build', () => {
  it('puts the hook path in core.js when it runs through a junction', () => {
    const { base } = makeStore('bundle-junction', { init: false });
    const real = join(base, 'real');
    writeFiles(real, {
      ...Object.fromEntries(HOOK_PATH.map((file) => [file, 'export const x = () => 1;\n'])),
      'dist/cli.js':
        "import { x } from './surface/cli/cli-runtime.js';\nexport const run = x;\nexport const later = () => import('./off-hook.js');\n",
      'dist/off-hook.js': "import http from 'node:http';\nexport const serve = () => http;\n",
      'dist/db/migrations/index.js': 'export const m = 1;\n',
    });
    const link = join(base, 'link');
    symlinkSync(real, link, 'junction');
    const built = runNode([ROLLDOWN, '-c', join(REPO, 'rolldown.config.mjs')], link, process.env);
    expect(built.status, built.stderr).toBe(0);
    const core = join(real, 'dist', 'bundle', 'core.js');
    expect(existsSync(core)).toBe(true);
    expect(readFileSync(core, 'utf8')).toContain('dist/surface/cli/cli-runtime.js');
    expect(readFileSync(core, 'utf8')).not.toContain('node:http');
  });

  it('runs the compile steps of npm run build in the MCP image', () => {
    const compile = buildScriptSteps().filter((step) => !step.startsWith('node '));
    const dockerfile = readFileSync(join(REPO, 'deploy', 'mcp', 'Dockerfile'), 'utf8').split(/\r?\n/);
    expect(dockerfile).toContain(`RUN ${compile.map((step) => `npx ${step}`).join(' && ')}`);
  });

  it('leaves the public API loadable from a consumer that bundles it', () => {
    const { base } = makeStore('consumer-bundle', { init: false });
    writeFiles(base, {
      'package.json': JSON.stringify({ name: 'hippo-consumer', type: 'module' }),
      'entry.js': `export { estimateTokens } from ${JSON.stringify(join(REPO, 'dist', 'index.js').replaceAll('\\', '/'))};\n`,
      'rolldown.config.mjs':
        "export default { input: 'entry.js', platform: 'node', output: { dir: 'out', format: 'esm' } };\n",
    });
    const built = runNode([ROLLDOWN, '-c', 'rolldown.config.mjs'], base, process.env);
    expect(built.status, built.stderr).toBe(0);
    const run = runNode(
      [
        '--input-type=module',
        '-e',
        "const m = await import('./out/entry.js'); console.log(m.estimateTokens('four words'));",
      ],
      base,
      homeEnv(base),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(Number(run.stdout)).toBeGreaterThan(0);
  });
});
