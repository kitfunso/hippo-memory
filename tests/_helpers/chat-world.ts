// One person's project folder with its store, and one chat about it: what is said, and what each save from it stores.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { makeRoot } from './make-root.js';
import { loadAllEntries } from './root-forms.js';
import { runCliAs } from './run-cli-as.js';
import type { InProcessResult } from './run-in-process.js';
import { initTestStore } from './store-template.js';

export interface ChatWorld {
  readonly home: string;
  /** The project folder, and its store. */
  readonly folder: string;
  readonly root: string;
  /** Runs a command in the project folder, or in `cwd`; in `home` it reads the global store. */
  readonly hippo: (args: readonly string[], opts?: ChatCommand) => Promise<InProcessResult>;
  /** Adds one line to the chat file, `minutes` from now. */
  readonly say: (role: 'user' | 'assistant', text: string, minutes?: number, uuid?: string) => void;
  /** Ends the chat, as the agent's own hook does; it can end again after more is said. */
  readonly end: (...args: string[]) => Promise<string>;
  readonly rows: () => MemoryEntry[];
  /** The stored texts that hold `words`, each with where it came from. */
  readonly holding: (words: string) => string[];
}

export interface ChatCommand {
  readonly input?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ChatWorldOptions {
  /** False for a folder that is no Git checkout. */
  readonly git?: boolean;
  readonly config?: object;
}

export function chatWorld({ git = true, config }: ChatWorldOptions = {}): ChatWorld {
  const home = makeRoot('chat-world', { init: false });
  const folder = path.join(home, 'birch');
  fs.mkdirSync(git ? path.join(folder, '.git') : folder, { recursive: true });
  const root = path.join(folder, '.hippo');
  const globalRoot = path.join(home, '.hippo');
  initTestStore(globalRoot);
  initTestStore(root);
  if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: globalRoot, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
  const chat = path.join(home, 'chat.jsonl');
  const log = path.join(home, 'end.log');
  fs.writeFileSync(chat, '');
  const hippo: ChatWorld['hippo'] = (args, opts) =>
    runCliAs([...args], { cwd: folder, ...opts, env: { ...env, ...opts?.env } });
  const rows = () => loadAllEntries(root, 'default');
  return {
    home,
    folder,
    root,
    hippo,
    rows,
    say(role, text, minutes = 0, uuid) {
      const timestamp = new Date(Date.now() + minutes * 60_000).toISOString();
      const content = role === 'user' ? text : [{ type: 'text', text }];
      fs.appendFileSync(chat, `${JSON.stringify({ type: role, uuid, timestamp, message: { role, content } })}\n`);
    },
    async end(...more) {
      const args = ['__session-end-worker', '--transcript', chat, '--session-id', 's1', '--log-file', log];
      await hippo([...args, ...more]);
      // A save after a reply writes no log.
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    },
    holding: (words) =>
      rows()
        .filter((row) => row.content.toLowerCase().includes(words.toLowerCase()))
        .map((row) => `${row.source}: ${row.content}`)
        .sort(),
  };
}

/** The id a command printed. */
export function idIn({ stdout }: Pick<InProcessResult, 'stdout'>): string {
  const id = /mem_[0-9a-f]+/.exec(stdout)?.[0];
  if (id === undefined) throw new Error(`no memory id in: ${stdout}`);
  return id;
}
