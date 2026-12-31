import { evalStoreRules } from '../../infra/eval-switches.js';
import {
  adminActor,
  contextReach,
  type ContextReach,
  type ContextWith,
  type GlobalInReach,
} from '../../api/types.js';
import type { ConfiguredFolder } from '../../base/config/configured-folder.js';
import type { SyncOptions } from '../../api/agent-memories.js';
import type { Machine } from '../../base/util/agent-homes.js';
import { ledgerReachOf, type LedgerReach } from '../../api/ledger-db.js';
import { configReader, type ConfigReader } from '../../host/config-file.js';
import type { AutoSleepRunner } from '../../api/sleep/auto-sleep.js';
import { rerankerWithClef } from '../../api/recall/rows.js';
import type { McpContext, McpHost, McpTools } from '../mcp/protocol.js';
import type { ImportFiles } from '../importers/core.js';
import type { HippoStore, StoreGroups } from '../../base/ports/store-index.js';
import type { OptionalGroup, StoreWith } from '../../base/ports/store.js';
import {
  askingNearestFirst,
  claimFolderRows,
  defaultImportFiles,
  defaultImportStores,
  defaultReach,
  defaultStore,
  runStoreBatch,
  runStoreHookRequest,
  runStoreRequest,
  type StoreOptions,
  type StoreSession,
} from '../open-store.js';
import { cliRuntime } from './cli-runtime.js';
import { cliGlobalRoot } from './cli-global.js';
import { hostOnRealPath, hostsByGlobal, type Host } from '../../host/host.js';
import { currentMachine } from '../../infra/machine.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import {
  envClefSettings,
  envLossAversionRatio,
  envRuntimeSettings,
  envTenant,
} from '../../base/util/env.js';
import type { RerankerFn } from '../../base/ports/reranker.js';
import type { EmbedderFor } from '../../base/ports/embedder.js';
import {
  createCallerState,
  newRowsOn,
  type AutoSleepHost,
  type CallerState,
} from '../../api/callers.js';
import { rootInfra } from '../../infra/ports.js';
import { serverNearestAsk } from './server-nearest.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';
import { DetachedSet } from '../../base/util/detached-set.js';

const hostFor = hostsByGlobal();

export function cliHost(): Host {
  return hostFor(cliGlobalRoot());
}

export function cliMachine(): Machine {
  return currentMachine(hostOnRealPath(cliGlobalRoot()));
}

/** The CLI process's config reader: the stdio MCP server lives as long as its host, so each call
 * parses an unchanged config.json once. */
export const cliConfig: ConfigReader = configReader(envRuntimeSettings);

/** The CLI process's outside services: one reranker registry for every command and stdio MCP
 * call it runs. */
export const cliInfra = rootInfra(cliHost);

/** A registry reranker with the CLEF transport this process's environment names, for a script
 * that reranks outside a recall. */
export function cliReranker(name: string | null | undefined): RerankerFn | null {
  return rerankerWithClef({ infra: cliInfra() }, name, envClefSettings());
}

// A CLI process runs one command, so the session that command opened is this root's state, as
// cliHost is, not a scope.
let commandSession: StoreSession | undefined;

// A session's stores hold the runtime its handles return to, so a stdio loop's frames and stores
// share one.
function cliStoreOptions(session: StoreSession | undefined): StoreOptions {
  return {
    ...evalStoreRules(envLossAversionRatio()),
    runtime: session?.runtime ?? cliRuntime(),
    session,
    globalRoot: cliGlobalRoot(),
  };
}

/** The store kind the CLI opens: hippo.db, with every group. */
export type CliStore = HippoStore & StoreGroups;

/** The store the CLI and the stdio MCP server open; it is opened here so src/surface/mcp never
 * names the adapter. A `hippo serve` on the same store answers its nearest-row reads from the
 * graph it holds. */
export function cliStore(
  hippoRoot: string,
  session: StoreSession | undefined = commandSession,
): CliStore {
  const opts = cliStoreOptions(session);
  const maxVectors = cliConfig(hippoRoot).vectorGraph.maxVectors;
  return askingNearestFirst(defaultStore(hippoRoot, opts), {
    hippoRoot,
    ask: serverNearestAsk(hippoRoot),
    maxVectors,
    opts,
  });
}

/** A folder's hippo.db with its config, as sharing and sync take each side; the global one may
 * not exist yet. */
export function cliFolder(hippoRoot: string): ConfiguredFolder<HippoStore & StoreGroups> {
  return {
    store: cliStore(hippoRoot),
    config: cliConfig(hippoRoot),
    embedderFor: cliInfra().embedderFor,
  };
}

/** The folder's hippo.db as an import reaches it, answering at once: the published importers
 * return their result. */
export function cliImportFiles(
  hippoRoot: string,
  session: StoreSession | undefined = commandSession,
): ImportFiles {
  return defaultImportFiles(hippoRoot, cliStoreOptions(session));
}

/** An import's batch on `hippoRoot`: one handle per store for its synchronous run of writes. */
export function cliImportBatch(hippoRoot: string): <T>(run: (files: ImportFiles) => T) => T {
  return (run) => runStoreBatch((session) => run(cliImportFiles(hippoRoot, session)), cliRuntime());
}

/** Gives `folder` its notes in the global store that carry only its folder name. */
export function cliClaimFolderRows(folder: string): void {
  claimFolderRows(cliGlobalRoot(), folder, cliStoreOptions(commandSession));
}

/** Creates the global store, or finishes one that was partly made: what a first share needs of
 * it. */
export function cliInitGlobal(): void {
  const globalRoot = cliGlobalRoot();
  defaultImportFiles(globalRoot, { globalRoot }).ensure();
}

async function asCommand<T>(session: StoreSession, run: () => T | Promise<T>): Promise<T> {
  const outer = commandSession;
  commandSession = session;
  try {
    return await run();
  } finally {
    commandSession = outer;
  }
}

/** One handle per store at the hook's lock wait; a store still busy after it skips the hook's
 * work and answers undefined. */
export function cliHookRequest<T>(run: () => T | Promise<T>): Promise<T | undefined> {
  return runStoreHookRequest((session) => asCommand(session, run), cliRuntime());
}

/** A CLI verb's agent-memory import options: each target reads its own config.json and opens
 * through the default store, scored by this process's loss-aversion ratio as cliStore's stores
 * are. */
export function cliSyncOptions(
  tenantId: string,
  machine: Machine,
  extra: Pick<SyncOptions, 'dryRun' | 'busyWaitMs' | 'asked'> = {},
): SyncOptions {
  const stores = defaultImportStores(cliStoreOptions(commandSession));
  return { tenantId, configAt: cliConfig, machine, stores, run: cliInfra(), ...extra };
}

/** A vault import's batch on `hippoRoot`: one handle per store for its run of guard probes. */
export function cliStoreBatch(
  hippoRoot: string,
): <T>(run: (store: HippoStore & StoreGroups) => Promise<T>) => Promise<T> {
  return (run) =>
    runStoreRequest((session) => run(cliStore(hippoRoot, session)), 'cli', cliRuntime());
}

/** The session a scoped CLI verb runs in, one handle per store; named here so no other surface
 * opens one. */
export function cliRequest<T>(run: () => T | Promise<T>): Promise<T> {
  return runStoreRequest((session) => asCommand(session, run), 'cli', cliRuntime());
}

/** Where a verb hands work it does not wait on, such as an embed: the command's runtime, which
 * settles it before the command ends. Outside a command no runtime closes under it, so it runs on
 * unowned, as before. */
export function cliDetached(): DetachedWork {
  return cliRuntime() ?? new DetachedSet();
}

/** The CLI's store is hippo.db, which sets every optional group, so its verbs call the api
 * unchecked; the folder rides beside the api's Context for the verbs that reopen it. */
export type CliContext = ContextWith<OptionalGroup> & { readonly hippoRoot: string };

/** The stores a CLI call on `hippoRoot` reaches, each global one with its config and on the
 * call's session. */
function cliReach(
  hippoRoot: string,
  store: HippoStore & StoreGroups,
  embedderFor: EmbedderFor,
  session = commandSession,
): ContextReach {
  const { ledger, folderFiles } = store;
  return contextReach(
    defaultReach({
      hippoRoot,
      store,
      openGlobal: (root) => cliStore(root, session),
      host: cliHost(),
    }),
    cliConfig,
    embedderFor,
    { ledger, folderFiles, config: cliConfig(hippoRoot) },
  );
}

// The one place the CLI names its audit actor and builds its store; root is a parameter because
// some verbs target the global store. A command's callers start empty unless its caller holds a
// set; a CLI write starts no sleep.
export function cliApiContext(
  hippoRoot: string,
  tenantId: string,
  callers: CallerState = createCallerState(),
): CliContext {
  const store = cliStore(hippoRoot);
  // Read here, once per command, so a long-lived caller of this function never pins a stale config.
  const config = cliConfig(hippoRoot);
  const infra = cliInfra();
  const reach = cliReach(hippoRoot, store, infra.embedderFor);
  return {
    hippoRoot,
    tenantId,
    actor: adminActor(CLI_ACTOR),
    store,
    reach,
    config,
    callers,
    infra,
    detached: cliRuntime(),
  };
}

/** A second store a CLI read searches beside its own, with that store's config. */
export function cliSecondStore(root: string): GlobalInReach {
  return { root, store: cliStore(root), config: cliConfig(root) };
}

/** Where a hook on `hippoRoot` books its ledger rows: the folder's store, else the global one,
 * probed once here. */
export function cliLedgerReach(hippoRoot: string): LedgerReach {
  return ledgerReachOf({
    reach: cliReach(hippoRoot, cliStore(hippoRoot), cliInfra().embedderFor),
    config: cliConfig(hippoRoot),
  });
}

/** `root`'s sleeps for hippo_sleep, in the child process that a server sleeps in, so a long one blocks
 * no other call. One line for each root; loaded on the first sleep. */
function rootSleeps(root: string): NonNullable<McpContext['sleep']> {
  let line: Promise<NonNullable<McpContext['sleep']>> | undefined;
  return async (ctx, opts) => {
    line ??= import('../server/sleep-offload.js').then((mod) => {
      const queue = mod.createSleepQueue(root, cliGlobalRoot(), true);
      return (api, sleepOpts) => queue.sleep(api, sleepOpts, mod.OWN_SLEEP_ROOM);
    });
    return (await line)(ctx, opts);
  };
}

/** `root`'s auto-sleep on a session of its own: the sleep outlives the frame whose write started
 * it. */
function rootAutoSleep(root: string, hostTenantId: string): AutoSleepRunner {
  return async () => {
    const [{ autoSleepConsolidate }, { sleepWasRefused }] = await Promise.all([
      import('../../api/sleep/auto-sleep.js'),
      import('../../api/sleep/one-sleep.js'),
    ]);
    const outcome = await runStoreRequest(
      (session) =>
        autoSleepConsolidate({
          store: cliStore(root, session),
          config: cliConfig(root),
          tenantId: hostTenantId,
          infra: cliInfra(),
        }),
      'cli',
      cliRuntime(),
    );
    return sleepWasRefused(outcome) ? outcome : undefined;
  };
}

interface RootSleeps {
  readonly auto: Pick<AutoSleepHost, 'run' | 'latch'>;
  readonly asked: NonNullable<McpContext['sleep']>;
}

function sleepsByRoot(hostTenantId: string): (root: string) => RootSleeps {
  const byRoot = new Map<string, RootSleeps>();
  return (root) => {
    let sleeps = byRoot.get(root);
    if (sleeps === undefined) {
      const auto = { run: rootAutoSleep(root, hostTenantId), latch: { held: false } };
      sleeps = { auto, asked: rootSleeps(root) };
      byRoot.set(root, sleeps);
    }
    return sleeps;
  };
}

function mcpToolsOnce(): () => Promise<McpTools<CliStore>> {
  let table: Promise<McpTools<CliStore>> | undefined;
  return () => (table ??= import('../mcp/request.js').then((mod) => mod.allMcpTools()));
}

export function cliStdioHost(): McpHost<CliStore> {
  const hostTenantId = envTenant();
  const shared = createCallerState();
  const loadTools = mcpToolsOnce();
  const detached = cliRuntime() ?? new DetachedSet();
  const sleepsOf = sleepsByRoot(hostTenantId);
  const callersOn = (root: string, store: StoreWith<'reports'>): CallerState => ({
    ...shared,
    autoSleep: { ...sleepsOf(root).auto, hostTenantId, newSince: newRowsOn(store) },
  });
  const contextIn =
    (session: StoreSession, signal: AbortSignal, tools: McpTools<CliStore>) =>
    (hippoRoot: string, tenantId: string, cwd?: string): McpContext<CliStore> => {
      const store = cliStore(hippoRoot, session);
      const own = cliInfra();
      const infra = cwd === undefined ? own : { ...own, machine: { ...own.machine, cwd } };
      return {
        hippoRoot,
        tenantId,
        actor: 'mcp',
        role: 'admin',
        hostAdmin: true,
        stdio: true,
        store,
        storeFor: (own) => own,
        tools,
        config: cliConfig(hippoRoot),
        reach: cliReach(hippoRoot, store, infra.embedderFor, session),
        callers: callersOn(hippoRoot, store),
        infra,
        signal,
        detached,
        sleep: sleepsOf(hippoRoot).asked,
      };
    };
  return {
    runFrame: async (signal, run) => {
      const frameTools = await loadTools();
      return runStoreRequest(
        (session) => run(contextIn(session, signal, frameTools)),
        'cli',
        cliRuntime(),
      );
    },
    settle: (withinMs) => detached.settle(withinMs),
  };
}
