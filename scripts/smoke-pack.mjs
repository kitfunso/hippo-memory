import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packAndInstall } from './lib/pack-install.mjs';
import { AGENT_HOME_KEYS } from './lib/test-env-scrub.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function quote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

function run(command, cwd, env) {
  console.log(`> ${command}`);
  return execSync(command, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

// The packed CLI must never reach the developer's real ~/.hippo or ~/.claude, so every home it can read moves into the sandbox.
function sandboxEnv(home) {
  const moved = new Set(
    [...AGENT_HOME_KEYS, 'XDG_DATA_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].map((key) =>
      key.toUpperCase(),
    ),
  );
  const inherited = Object.entries(process.env).filter(([key]) => {
    const name = key.toUpperCase();
    return !name.startsWith('HIPPO_') && !moved.has(name);
  });
  return {
    ...Object.fromEntries(inherited),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    HIPPO_HOME: path.join(home, '.hippo'),
  };
}

const forwardSlashes = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);

function assertListedInSandbox(home, workspaceDir) {
  const registry = path.join(home, '.hippo', 'workspaces.json');
  const listed = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')).workspaces : [];
  const expected = forwardSlashes(fs.realpathSync.native(workspaceDir));
  if (!listed.includes(expected)) {
    throw new Error(`Pack smoke test expected ${registry} to list ${expected}, got ${JSON.stringify(listed)}`);
  }
}

let pack = null;

try {
  run('npm run build', repoRoot);

  pack = packAndInstall(repoRoot, { log: (line) => console.log(`> ${line}`) });
  const { installDir } = pack;
  const workspaceDir = path.join(pack.scratchRoot, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const home = path.join(pack.scratchRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = sandboxEnv(home);

  const hippoBin =
    process.platform === 'win32'
      ? path.join(installDir, 'node_modules', '.bin', 'hippo.cmd')
      : path.join(installDir, 'node_modules', '.bin', 'hippo');

  const initOutput = run(`${quote(hippoBin)} init --no-schedule --no-hooks`, workspaceDir, env);
  if (!/Initialized Hippo/i.test(initOutput)) {
    throw new Error(`Pack smoke test expected init confirmation, got:\n${initOutput}`);
  }
  assertListedInSandbox(home, workspaceDir);

  const statusOutput = run(`${quote(hippoBin)} status`, workspaceDir, env);
  if (!/Hippo Status/i.test(statusOutput)) {
    throw new Error(`Pack smoke test expected status output, got:\n${statusOutput}`);
  }

  const rememberOutput = run(`${quote(hippoBin)} remember "pack smoke memory" --tag smoke`, workspaceDir, env);
  const idMatch = rememberOutput.match(/\[(mem_[^\]]+)\]/);
  if (!idMatch) {
    throw new Error(`Could not extract memory id from remember output:\n${rememberOutput}`);
  }
  const memoryId = idMatch[1];

  const recallOutput = run(`${quote(hippoBin)} recall "pack smoke memory"`, workspaceDir, env);
  if (!recallOutput.toLowerCase().includes('pack smoke memory')) {
    throw new Error(`Pack smoke test expected recall output to include stored memory, got:\n${recallOutput}`);
  }

  const outcomeOutput = run(`${quote(hippoBin)} outcome --good`, workspaceDir, env);
  if (!/Applied positive outcome/i.test(outcomeOutput)) {
    throw new Error(`Pack smoke test expected outcome confirmation, got:\n${outcomeOutput}`);
  }

  const snapshotSaveOutput = run(
    `${quote(hippoBin)} snapshot save --task "Pack smoke task" --summary "Pack smoke summary" --next-step "Clear the snapshot"`,
    workspaceDir,
    env,
  );
  if (!/Saved active task snapshot/i.test(snapshotSaveOutput)) {
    throw new Error(`Pack smoke test expected snapshot save confirmation, got:\n${snapshotSaveOutput}`);
  }

  const snapshotShowOutput = run(`${quote(hippoBin)} snapshot show`, workspaceDir, env);
  if (!snapshotShowOutput.includes('Pack smoke task') || !snapshotShowOutput.includes('Clear the snapshot')) {
    throw new Error(`Pack smoke test expected snapshot show output, got:\n${snapshotShowOutput}`);
  }

  const contextOutput = run(`${quote(hippoBin)} context --auto --budget 200`, workspaceDir, env);
  if (!contextOutput.includes('## Active Task Snapshot')) {
    throw new Error(`Pack smoke test expected context output to include active snapshot, got:\n${contextOutput}`);
  }

  const snapshotClearOutput = run(`${quote(hippoBin)} snapshot clear`, workspaceDir, env);
  if (!/Cleared active task snapshot/i.test(snapshotClearOutput)) {
    throw new Error(`Pack smoke test expected snapshot clear confirmation, got:\n${snapshotClearOutput}`);
  }

  const conflictsOutput = run(`${quote(hippoBin)} conflicts`, workspaceDir, env);
  if (!/No memory conflicts found/i.test(conflictsOutput)) {
    throw new Error(`Pack smoke test expected no conflicts output, got:\n${conflictsOutput}`);
  }

  const inspectOutput = run(`${quote(hippoBin)} inspect ${memoryId}`, workspaceDir, env);
  if (!inspectOutput.includes(memoryId)) {
    throw new Error(`Pack smoke test expected inspect output for ${memoryId}, got:\n${inspectOutput}`);
  }

  const forgetOutput = run(`${quote(hippoBin)} forget ${memoryId}`, workspaceDir, env);
  if (!/Forgot /i.test(forgetOutput)) {
    throw new Error(`Pack smoke test expected forget confirmation, got:\n${forgetOutput}`);
  }

  console.log('Pack smoke test passed.');
} finally {
  pack?.cleanup();
}
