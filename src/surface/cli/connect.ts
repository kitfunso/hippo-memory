// `hippo connect`: lets an app that takes an address and a key use the memory on this PC.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { installCrashHandlers, installSignalHandlers } from '../../base/util/crash-handlers.js';
import { envTenant, processEnv } from '../../base/util/env.js';
import { tryParseUrl } from '../../base/util/net.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import * as chat from '../../host/chat-connections.js';
import { isSharedStore } from '../../host/config-file.js';
import { ensureKeyGitignored } from '../../host/key-gitignore.js';
import { isGlobalStoreRoot, isInitialized } from '../../host/project-identity.js';
import { realpathOrResolve } from '../../host/real-path.js';
import { answersAs, freePort, hasApps, serveChat } from '../server/chat-server.js';
import { DEFAULT_SHUTDOWN_DRAIN_MS, shutdownBoundMs } from '../server/lifecycle.js';
import { closeToOthers } from '../server/local-key.js';
import { cliInitGlobal, cliStdioHost } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { connectedText } from './connect-steps.js';
import { CliExit, fail } from './exit.js';
import { boolFlag, repeatedFlag, stringFlagOrExit, type CommandContext } from './flag-values.js';
import { spawnDetachedWorker } from './hook-runtime.js';
import { skipsUnderNpx, startAtSignIn } from './install-steps.js';
import { closeFunnel, funnelOf, openFunnel, PROGRAMS, type Programs } from './way-in.js';

const FIRST_PORT = 6791;
const START_WAIT_MS = 15_000;
const LOG = 'connect.log';

type File = chat.ChatConnections;
/** What the command starts; a test hands in stand-ins. */
interface Outside {
  readonly programs: Programs;
  readonly startServer: (home: string) => void;
}
interface Wish {
  readonly name: string;
  /** The stores of the picked projects; none leaves the picks as they are. */
  readonly projects: readonly string[];
  readonly url: string | undefined;
}

export async function handleConnect(
  { args: [name = ''], flags }: CommandContext,
  outside: Outside = { programs: PROGRAMS, startServer },
): Promise<void> {
  if (boolFlag(flags, 'serve')) return serveUntilEnded(cliGlobalRoot());
  if (!chat.CHAT_APP_NAME.test(name)) {
    fail('Name the app with 1 to 30 small letters, digits and "-": hippo connect <name>');
  }
  if (boolFlag(flags, 'off')) return disconnect(name, outside.programs);
  const url = stringFlagOrExit(flags, 'url');
  const projects = repeatedFlag(flags, 'project').map(pickedStore);
  return connect({ name, projects, url: url === undefined ? url : ownAddress(url) }, outside);
}

/** Starts the chat server so that it outlives this command. */
function startServer(home: string): void {
  const out = fs.openSync(path.join(home, LOG), 'a', 0o600);
  const env = { ...processEnv(), HIPPO_HOME: home };
  const args = [process.argv[1]!, 'connect', '--serve'];
  spawnDetachedWorker('connect', args, undefined, { cwd: home, env, stdio: ['ignore', out, out] });
  fs.closeSync(out);
}

async function serveUntilEnded(home: string): Promise<void> {
  const server = await serveChat({
    home,
    host: cliStdioHost(),
    closeFunnel: (file) => closeFunnel(PROGRAMS, file),
  });
  if (server === undefined) return;
  const shutdown = { run: server.stop, boundMs: shutdownBoundMs(DEFAULT_SHUTDOWN_DRAIN_MS) };
  installSignalHandlers('connect', shutdown);
  installCrashHandlers('connect', shutdown);
  await server.ended;
}

/** The store of a picked folder; one inside a project is refused, since it does not stand for the project. */
function pickedStore(folder: string): string {
  const store = path.join(path.resolve(folder), HIPPO_DIR);
  if (!isInitialized(store)) fail(`${folder} has no hippo store. Run hippo init there first.`);
  if (isSharedStore(store) || isGlobalStoreRoot(store)) {
    fail(`The store in ${folder} is not of one project, so an app cannot read it. Leave it out.`);
  }
  return realpathOrResolve(store);
}

/** The person's own address, without the /mcp that hippo adds. */
function ownAddress(text: string): string {
  const url = tryParseUrl(text);
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    fail('--url takes the https address that leads to this PC, such as https://pc.example.com');
  }
  return `${url.origin}${url.pathname.replace(/\/(mcp\/?)?$/, '')}`;
}

const NO_WAY = {
  none:
    'hippo needs a way in from the internet. Install Tailscale (https://tailscale.com/download), sign in, and run ' +
    'this command again. With an https address of your own, add --url <address>.',
  'no-answer': 'Tailscale does not answer. Run tailscale up to sign in, then this command again.',
  busy:
    'Port 443 of Tailscale is in use for something else, so hippo does not touch it. Free it (tailscale funnel ' +
    '--https=443 off), or add --url <address> with an https address of your own.',
  shared:
    'Port 443 of Tailscale also holds a path that is not of hippo, so hippo does not touch it. Take that path away, ' +
    'or add --url <address> with an https address of your own.',
};
const STILL_OPEN =
  'Tailscale Funnel still leads to hippo. Close it with tailscale funnel --https=443 off, or run tailscale up. Then ' +
  'run this again:';

/** Where apps reach this PC: an address of the person's own, given now or before, else Tailscale Funnel. */
function chooseWay(
  file: File | undefined,
  own: string | undefined,
  programs: Programs,
): Pick<File, 'url' | 'funnel'> {
  const url = own ?? (file?.funnel ? undefined : file?.url);
  if (url !== undefined) return { url, funnel: undefined };
  const funnel = funnelOf(programs, file);
  if (!('url' in funnel)) fail(NO_WAY[funnel.kind]);
  return { url: funnel.url, funnel: true };
}

/** The port stays while an app is connected or our server still answers on it, since the way in leads to it. */
async function portFor(file: File | undefined): Promise<number> {
  if (file === undefined) return freePort(FIRST_PORT);
  const { port } = file;
  return hasApps(file) || (await answersAs(file)) ? port : freePort(port);
}

/** The file with the app in it. A new app gets its key last, so nobody can use it before all else works. */
function withApp(
  old: File | undefined,
  { name, projects }: Wish,
  way: Pick<File, 'url' | 'port'>,
): File {
  const tenant = envTenant();
  const fresh = { keys: [], projects, ...(tenant !== DEFAULT_TENANT_ID && { tenant }) };
  const app = chat.chatConnectionOf(old, name) ?? fresh;
  const picks = projects.length > 0 ? projects : app.projects;
  const apps = { ...old?.apps, [name]: { ...app, projects: picks } };
  return { id: randomUUID(), ...old, ...way, ...(hasApps(old) && { port: old.port }), apps };
}

/** Starts the chat server unless it answers already, and gives the file once it does. */
async function untilServed(home: string, start: Outside['startServer']): Promise<File> {
  const end = Date.now() + START_WAIT_MS;
  for (let started = false; Date.now() < end; await pause(100)) {
    const file = chat.readChatConnections(home);
    if (file && (await answersAs(file))) return file;
    if (!started) start(home);
    started = true;
  }
  const log = path.join(home, LOG);
  const last = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').at(-1) : '';
  return fail(`The chat server did not start. The last line of ${log} says why:\n${last}`);
}

/** Gives the app its key; undefined when it has one or was taken out meanwhile. */
async function giveKey(home: string, name: string): Promise<string | undefined> {
  const { key, keyHash } = chat.newChatKey();
  let given: string | undefined;
  const add = (now: File | undefined): File | undefined => {
    const app = chat.chatConnectionOf(now, name);
    if (!now || !app || app.keys.length > 0) return now;
    given = key;
    return { ...now, apps: { ...now.apps, [name]: { ...app, keys: [{ hash: keyHash }] } } };
  };
  await chat.changeChatConnections(home, add, closeToOthers);
  return given;
}

const sayIfAny = (text: string): void => {
  if (text !== '') console.log(text);
};

async function connect(wish: Wish, { programs, startServer: start }: Outside): Promise<void> {
  const again = `hippo connect ${wish.name}`;
  const home = cliGlobalRoot();
  if (isSharedStore(home)) fail(`${home} is a shared store, so no app can use it.`);
  if (skipsUnderNpx('nothing was connected', undefined, again)) throw new CliExit(1);
  const before = chat.readChatConnections(home);
  const way = chooseWay(before, wish.url, programs);
  if (before?.funnel && !way.funnel && !closeFunnel(programs, before)) {
    fail(`${STILL_OPEN} ${again} --url ${way.url}`);
  }
  cliInitGlobal();
  ensureKeyGitignored(home, 'connect.*');
  const to = { ...way, port: await portFor(before) };
  await chat.changeChatConnections(home, (now) => withApp(now, wish, to), closeToOthers);
  const file = await untilServed(home, start);
  if (!file.funnel) {
    console.log(`Your address must lead to http://127.0.0.1:${file.port} on this PC.`);
  } else if (funnelOf(programs, file).kind !== 'ours') {
    console.log(
      `This opens port ${file.port} of this PC to the internet through Tailscale. ` +
        'Only an app with the key gets an answer there.',
    );
    if (!openFunnel(programs, file)) {
      fail(`Tailscale did not open the way in; its own words are above. Then run ${again} again.`);
    }
  }
  if (before?.url !== undefined && before.url !== way.url) {
    console.log('Apps that you connected before need the new address too.');
  }
  sayIfAny(startAtSignIn(home, true, programs.run, programs.platform));
  const key = await giveKey(home, wish.name);
  if (!chat.chatConnectionOf(chat.readChatConnections(home), wish.name)) {
    await closeAll(home, `${again} --off`, programs, file);
    fail(`${wish.name} was disconnected meanwhile, so it got no key.`);
  }
  const stores = chat.chatConnectionOf(file, wish.name)?.projects ?? [];
  const projects = stores.map((store) => path.basename(path.dirname(store)));
  console.log(connectedText({ name: wish.name, address: `${way.url}/mcp`, key, projects }));
  const here = path.resolve(HIPPO_DIR);
  const isProject = isInitialized(here) && !isSharedStore(here) && !isGlobalStoreRoot(here);
  if (stores.length === 0 && isProject) {
    console.log(`To let ${wish.name} read this project too: ${again} --project .`);
  }
}

async function disconnect(name: string, programs: Programs): Promise<void> {
  const home = cliGlobalRoot();
  const before = chat.readChatConnections(home);
  const names = Object.keys(before?.apps ?? {});
  const known = names.includes(name);
  if (!known) console.log(`${name} is not connected. Connected: ${names.join(', ') || 'none'}.`);
  if (before === undefined) return;
  const without = (now: File | undefined): File | undefined => {
    // An app with no key is a try that failed: it must not hold the way in open.
    const left = Object.entries(now?.apps ?? {}).filter(
      ([app, { keys }]) => app !== name && keys.length > 0,
    );
    return now && { ...now, apps: Object.fromEntries(left) };
  };
  const file = await chat.changeChatConnections(home, without, closeToOthers);
  if (known) console.log(`${name} is disconnected. Its key does not work any more.`);
  if (file) await closeAll(home, `hippo connect ${name} --off`, programs, file);
}

/** Takes away all that serves the apps, unless one is left. */
async function closeAll(
  home: string,
  again: string,
  programs: Programs,
  file: File,
): Promise<void> {
  if (hasApps(chat.readChatConnections(home))) return;
  if (file.funnel && !closeFunnel(programs, file)) fail(`${STILL_OPEN} ${again}`);
  const closed = (now: File | undefined): File | undefined => {
    const bare = now && { id: now.id, port: now.port, apps: {} };
    return hasApps(now) ? now : bare;
  };
  await chat.changeChatConnections(home, closed, closeToOthers);
  sayIfAny(startAtSignIn(home, false, programs.run, programs.platform));
}
