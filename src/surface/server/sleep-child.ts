// Entry of the process that runs one POST /v1/sleep or MCP auto-sleep; sleep-offload.ts starts it
// and nothing imports it. The sleep modules alone: the api barrel loads far more than one sleep
// needs, and every sleep pays for the start.
import { evalStoreRules } from '../../infra/eval-switches.js';
import { sleepWholeStore } from '../../api/sleep/sleep.js';
import { autoSleepConsolidate } from '../../api/sleep/auto-sleep.js';
import { sleepWasRefused } from '../../api/sleep/one-sleep.js';
import { rootInfra } from '../../infra/ports.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import { configReader } from '../../host/config-file.js';
import { createHost, type Host } from '../../host/host.js';
import {
  defaultReach,
  defaultStore,
  runStoreRequest,
  saveVectorGraphFile,
  type StoreSession,
  withStoreRuntime,
} from '../open-store.js';
import {
  envLossAversionRatio,
  envRuntimeSettings,
  envTenant,
  noModelLine,
} from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { SleepJob, SleepMessage, SleepReply } from './sleep-offload.js';
import { failureReply } from './failure-reply.js';
import type { SleepResult } from '../../api/sleep/sleep.js';
import { contextReach } from '../../api/types.js';
import type { HippoConfig } from '../../base/config/config.js';

type JobResult = SleepResult | Awaited<ReturnType<typeof autoSleepConsolidate>>;

// The vector graph build gives up this long before the server's deadline, so the child exits before
// it is killed.
const EXIT_MARGIN_MS = 5_000;

const loadConfig = configReader(envRuntimeSettings);
const storeIn = (session: StoreSession, globalRoot: string) => (root: string) =>
  defaultStore(root, { ...evalStoreRules(envLossAversionRatio()), session, globalRoot });

interface ChildRoot {
  readonly host: Host;
  readonly infra: () => InfraPorts;
}

async function sleepJob(
  { hippoRoot, ...job }: Extract<SleepJob, { kind: 'sleep' }>,
  session: StoreSession,
  root: ChildRoot,
): Promise<SleepResult> {
  const storeAt = storeIn(session, job.globalRoot);
  const store = storeAt(hippoRoot);
  const config = loadConfig(hippoRoot);
  const infra = root.infra();
  const reach = contextReach(
    defaultReach({
      hippoRoot,
      store,
      shared: job.shared,
      openGlobal: storeAt,
      host: root.host,
    }),
    loadConfig,
    infra.embedderFor,
    { ledger: store.ledger, folderFiles: store.folderFiles, config },
  );
  const result = await sleepWholeStore(
    { tenantId: job.tenantId, actor: job.actor, store, reach, config, infra },
    job.opts,
  );
  if (!infra.llm && !job.opts.dryRun && !sleepWasRefused(result)) warnNoModel(config);
  return result;
}

// A sleep that a switch asked more of than it could do says so once.
function warnNoModel({ smallModel }: HippoConfig): void {
  if (smallModel.sortPairs) {
    const line = noModelLine('smallModel.sortPairs is true', 'pair sorting');
    log.once('small-model-sort-pairs', 'warn', line);
  }
  if (smallModel.closeOldNote) {
    const line = noModelLine('smallModel.closeOldNote is true', 'closing old notes');
    log.once('small-model-close-old-note', 'warn', line);
  }
}

/** A sleep that changed the store saves its vector graph file, so a store whose server holds no
 * graph gets one; a refused sleep changed nothing. */
async function saveGraphAfter(job: SleepMessage, result: JobResult): Promise<void> {
  if (job.kind !== 'sleep' || job.opts.dryRun || sleepWasRefused(result)) return;
  const { maxVectors } = loadConfig(job.hippoRoot).vectorGraph;
  await saveVectorGraphFile(job.hippoRoot, job.globalRoot, {
    maxVectors,
    deadline: job.deadline - EXIT_MARGIN_MS,
  });
}

/** Resolves to the exit code once the channel has taken the reply, or failed to. */
function sendReply(reply: SleepReply<JobResult>): Promise<number> {
  return new Promise((resolve) => {
    process.send?.(reply, (sendErr: Error | null) => {
      if (sendErr) {
        log.error(
          `sleep child: sending the reply failed: ${errorMessage(sendErr)}`,
          errorFields(sendErr),
        );
      }
      resolve(sendErr ? 1 : 0);
    });
  });
}

process.once('message', (message) => {
  // SAFETY: sleep-offload.ts is the only writer on this channel and sends exactly one SleepMessage.
  const job = message as SleepMessage;
  const host = createHost(job.globalRoot);
  const root: ChildRoot = { host, infra: rootInfra(() => host) };
  const work = (session: StoreSession): Promise<JobResult> =>
    job.kind === 'consolidate'
      ? autoSleepConsolidate({
          store: storeIn(session, job.globalRoot)(job.hippoRoot),
          config: loadConfig(job.hippoRoot),
          tenantId: envTenant(),
          infra: root.infra(),
        })
      : sleepJob(job, session, root);
  withStoreRuntime((runtime) => runStoreRequest(work, 'server', runtime))
    .then((result): SleepReply<JobResult> => ({ ok: true, result }), failureReply)
    // Exit only once the reply is written, or the parent could see the process end first.
    .then(async (reply) => {
      const code = await sendReply(reply);
      // After the reply, so the sleep's caller never waits on the build; the server's queue waits
      // for the exit.
      if (reply.ok) await saveGraphAfter(job, reply.result);
      return code;
    })
    .catch((err) => {
      log.error(`sleep child: the reply could not be sent: ${errorMessage(err)}`, errorFields(err));
      return 1;
    })
    .then((code) => process.exit(code));
});
