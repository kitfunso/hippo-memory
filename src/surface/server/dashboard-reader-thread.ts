// Entry of the dashboard's reader thread; dashboard-reader.ts starts it and nothing imports it. It
// owns the snapshot clock and answers each read through the api's dashboard functions.
import { evalStoreRules } from '../../infra/eval-switches.js';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { adminActor } from '../../api/index.js';
import { dashboardDetailAfterWrite, dashboardMemoryDetail } from '../../api/dashboard/detail.js';
import { buildOverview, buildProjectDetail } from '../../api/dashboard/overview.js';
import { buildLessons } from '../../api/dashboard/lessons.js';
import { buildMemoryPage, buildSearch } from '../../api/dashboard/queries.js';
import { createSnapshotClock } from '../../api/dashboard/snapshot-clock.js';
import type { Context } from '../../api/types.js';
import { configReader } from '../../host/config-file.js';
import { chatFileHere } from '../capture/chat-file.js';
import { createHost } from '../../host/host.js';
import { defaultDashboardReads, defaultStore } from '../open-store.js';
import { envLossAversionRatio, envRuntimeSettings } from '../../base/util/env.js';
import { postReply } from '../../base/util/thread-reply.js';
import type { ReaderCall, ReaderInit, ReaderReply, ReaderValue } from './dashboard-reader.js';
import { failureReply } from './failure-reply.js';
import { rootInfra } from '../../infra/ports.js';

// The audit log's actor for every dashboard write.
const DASHBOARD_ACTOR = 'dashboard';

/** The thread is its own root, so it reads the strength model and clock its store and dashboard
 * reads open with. */
function readerStore(
  { hippoRoot, globalRoot }: ReaderInit,
  clock: { readonly nowMs: number; readonly wallMs: number },
) {
  const rules = { ...evalStoreRules(envLossAversionRatio()), globalRoot };
  const store = defaultStore(hippoRoot, rules);
  const reads = defaultDashboardReads(hippoRoot, rules);
  const stamps = createSnapshotClock(
    reads,
    () => clock.nowMs,
    () => clock.wallMs,
  );
  return { store, view: { reads, clock: stamps, chatFileHere } };
}

function serveReads(port: MessagePort, init: ReaderInit): void {
  const { hippoRoot, tenantId, globalRoot } = init;
  const loadConfig = configReader(envRuntimeSettings);
  const host = createHost(globalRoot);
  const infra = rootInfra(() => host);
  const clock = { nowMs: 0, wallMs: 0 };
  const { store, view } = readerStore(init, clock);
  const { reads } = view;
  const stamp = (fresh: boolean) => view.clock.at(tenantId, fresh);
  const context = (): Context => ({
    tenantId,
    actor: adminActor(DASHBOARD_ACTOR),
    store,
    config: loadConfig(hippoRoot),
    infra: infra(),
  });
  const run = async (call: ReaderCall): Promise<ReaderValue> => {
    const fresh = 'fresh' in call && call.fresh;
    switch (call.op) {
      case 'overview':
        return buildOverview(reads, await stamp(fresh));
      case 'project':
        return buildProjectDetail(reads, await stamp(fresh), call.key);
      case 'memories':
        return buildMemoryPage(reads, await stamp(fresh), call.key, call.query);
      case 'search':
        return buildSearch(reads, await stamp(fresh), call.text);
      case 'lessons':
        return buildLessons(reads, await stamp(fresh), call.query);
      case 'memory':
        return dashboardMemoryDetail(context(), view, call.memoryId, { fresh, nowMs: call.nowMs });
      case 'written':
        return dashboardDetailAfterWrite(context(), view, call, call.nowMs);
      case 'close':
        await reads.close();
        await store.close();
        return null;
    }
  };
  answerInOrder(port, clock, run);
}

// One call at a time, in the order sent, so a write's invalidation lands before the read that
// follows it.
function answerInOrder(
  port: MessagePort,
  clock: { nowMs: number; wallMs: number },
  run: (call: ReaderCall) => Promise<ReaderValue>,
): void {
  let turn: Promise<void> = Promise.resolve();
  port.on('message', (call: ReaderCall) => {
    turn = turn.then(async () => {
      clock.nowMs = call.nowMs;
      clock.wallMs = call.wallMs;
      answer(port, await replyTo(call, run));
      if (call.op === 'close') port.close();
    });
  });
}

// The server logs the failure with its request, so the thread only hands it back.
async function replyTo(
  call: ReaderCall,
  run: (call: ReaderCall) => Promise<ReaderValue>,
): Promise<ReaderReply> {
  try {
    return { id: call.id, ok: true, value: await run(call) };
  } catch (err) {
    return { id: call.id, ...failureReply(err) };
  }
}

/** Posts the reply; one that cannot be copied to the server becomes its failure, so no request
 * waits forever. */
function answer(port: MessagePort, reply: ReaderReply): void {
  postReply(port, {
    reply,
    transfer: [],
    failureOf: (err) => ({ id: reply.id, ...failureReply(err) }),
    what: `dashboard reader: reply ${reply.id}`,
  });
}

if (parentPort) {
  // SAFETY: dashboard-reader.ts is the only code that starts this file, and it passes a ReaderInit.
  serveReads(parentPort, workerData as ReaderInit);
}
