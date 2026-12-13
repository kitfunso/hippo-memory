// Scratch projects and CLI runs for the boundary rows of the delivery ledger: compaction and session end.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { removeScratch, scratch, type Scratch } from './compaction-hooks.js';
import { writeEntry } from './root-forms.js';
import { initTestStore } from './store-template.js';

const HIPPO_JS = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');

export const PROMPT_HOOK = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
const PIN = 'PINNED: always check the rollback plan before deploy';

export interface Project extends Scratch {
  /** The folder the hooks run in. */
  cwd: string;
}

interface Config {
  ledger?: boolean;
  holdout?: boolean;
}

interface ConfigFile {
  deliveryLedger: { enabled: boolean };
  pinnedInject: { promptRecall: boolean };
  pilot?: { holdoutRateBp: number };
}

function writeConfig(p: Project, { ledger = true, holdout = false }: Config = {}): void {
  const config: ConfigFile = {
    deliveryLedger: { enabled: ledger },
    pinnedInject: { promptRecall: false },
  };
  if (holdout) config.pilot = { holdoutRateBp: 10_000 };
  fs.writeFileSync(path.join(p.hippoRoot, 'config.json'), JSON.stringify(config));
}

/** A scratch project with a store, the ledger on and one pinned memory. */
export function project(config: Config = {}): Project {
  const s = scratch();
  initTestStore(s.hippoRoot);
  // Copilot and VS Code folders sit inside the scratch home so no run reads the real ones.
  const env = {
    ...s.env,
    COPILOT_HOME: path.join(s.dir, '.copilot'),
    APPDATA: path.join(s.dir, 'appdata'),
    XDG_CONFIG_HOME: path.join(s.dir, 'xdg-config'),
  };
  const p: Project = { ...s, env, cwd: s.proj };
  writeConfig(p, config);
  writeEntry(s.hippoRoot, { ...createMemory(PIN, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), pinned: true });
  return p;
}

export function dispose(p: Project): void {
  removeScratch(p);
}

export interface RunOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export function hippo(p: Project, args: string[], opts: RunOptions = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [HIPPO_JS, ...args], {
    cwd: opts.cwd ?? p.cwd,
    env: { ...p.env, ...opts.env },
    input: opts.input ?? '',
    encoding: 'utf8',
  });
}

export const promptPayload = (
  sessionId: string,
  prompt = 'how should the postgres migration rollback plan work',
): string => JSON.stringify({ session_id: sessionId, prompt, hook_event_name: 'UserPromptSubmit' });
