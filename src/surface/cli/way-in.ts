// The way in from the internet to the chat server: Tailscale Funnel on port 443.
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import * as fs from 'node:fs';
import { envPathDirs } from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { ChatConnections } from '../../host/chat-connections.js';
import { findOnPath } from '../../host/command-path.js';
import type { RunProgram } from './install-steps.js';

/** The outside programs that `hippo connect` starts; a test hands in stand-ins, so no real one runs. */
export interface Programs {
  readonly run: RunProgram;
  /** The full path of the tailscale program, or null when there is none. */
  readonly tailscale: () => string | null;
  readonly platform: NodeJS.Platform;
}

// The start at sign-in knows a shorter PATH than the person's shell.
const USUAL_PLACES = {
  win32: ['C:\\Program Files\\Tailscale\\tailscale.exe'],
  other: [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
  ],
};

export const PROGRAMS: Programs = {
  run: execFileSync,
  tailscale: () => {
    const { platform } = process;
    const win32 = platform === 'win32';
    const search = { dirs: envPathDirs(), exts: win32 ? ['.exe'] : [''], platform };
    const usual = USUAL_PLACES[win32 ? 'win32' : 'other'].find((file) => fs.existsSync(file));
    return findOnPath('tailscale', search) ?? usual ?? null;
  },
  platform: process.platform,
};

const CALL: ExecFileSyncOptionsWithStringEncoding = {
  encoding: 'utf-8',
  stdio: 'pipe',
  windowsHide: true,
  timeout: 15_000,
};

interface ServeStatus {
  readonly Web?: Record<
    string,
    { readonly Handlers?: Record<string, { readonly Proxy?: string }> }
  >;
  readonly AllowFunnel?: Record<string, boolean>;
}
type Ports = Pick<ChatConnections, 'port' | 'funnel'>;

/** What Tailscale has on port 443 of this PC: nothing, our Funnel, ours beside a path of the person's own (shared), or
 * something else (busy). hippo changes only the first two. */
export type Funnel =
  | { readonly kind: 'none' | 'no-answer' | 'busy' | 'shared' }
  | { readonly kind: 'free' | 'ours'; readonly exe: string; readonly url: string };

export function funnelOf({ run, tailscale }: Programs, ports?: Ports): Funnel {
  const exe = tailscale();
  if (exe === null) return { kind: 'none' };
  try {
    const { BackendState, Self } = JSON.parse(run(exe, ['status', '--json'], CALL));
    if (BackendState !== 'Running' || !Self?.DNSName) return { kind: 'no-answer' };
    const name = String(Self.DNSName).replace(/\.$/, '');
    const found = { exe, url: `https://${name}` };
    const text = run(exe, ['serve', 'status', '--json'], CALL);
    if (!/[":]443"/.test(text)) return { kind: 'free', ...found };
    // SAFETY: each field is optional here, and any other shape ends as busy or no-answer.
    const { Web, AllowFunnel } = JSON.parse(text) as ServeStatus;
    const { '/': root, ...more } = Web?.[`${name}:443`]?.Handlers ?? {};
    const targets = ports ? [ports.port, ports.funnel].map((n) => `http://127.0.0.1:${n}`) : [];
    if (!targets.includes(root?.Proxy ?? '')) return { kind: 'busy' };
    if (Object.keys(more).length > 0) return { kind: 'shared' };
    return { kind: AllowFunnel?.[`${name}:443`] ? 'ours' : 'free', ...found };
  } catch (err) {
    log.debug(`tailscale gave no status: ${errorMessage(err)}`, errorFields(err));
    return { kind: 'no-answer' };
  }
}

function funnel({ run }: Programs, exe: string, args: string[], opts = CALL): boolean {
  try {
    run(exe, ['funnel', ...args], opts);
    return true;
  } catch (err) {
    // Once, since the server tries again every 30 seconds.
    const text = `tailscale funnel did not work: ${errorMessage(err)}`;
    log.once('tailscale-funnel', 'warn', text, errorFields(err));
    return false;
  }
}

/** Opens Funnel to the port of the file. The first time Tailscale prints a link that the person must click, so this
 * call has no time limit and shows its output. */
export function openFunnel(programs: Programs, file: Ports): boolean {
  const now = funnelOf(programs, file);
  if (now.kind !== 'free') return now.kind === 'ours';
  const shown = { encoding: 'utf-8', stdio: 'inherit' } as const;
  funnel(programs, now.exe, ['--bg', '--yes', String(file.port)], shown);
  return funnelOf(programs, file).kind === 'ours';
}

function changeOurs(programs: Programs, file: Ports, args: string[]): boolean {
  const now = funnelOf(programs, file);
  if (now.kind === 'ours') return funnel(programs, now.exe, args);
  return now.kind !== 'no-answer' && now.kind !== 'shared';
}

/** Closes our Funnel; false means that it may still be open. */
export const closeFunnel = (programs: Programs, file: Ports): boolean =>
  changeOurs(programs, file, ['--https=443', 'off']);

/** Leads our Funnel to the port of the file; false means that it may still lead to the old one. */
export const moveFunnel = (programs: Programs, file: Ports): boolean =>
  changeOurs(programs, file, ['--bg', '--yes', String(file.port)]);
