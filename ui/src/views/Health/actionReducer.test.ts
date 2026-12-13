import { describe, expect, it } from "vitest";
import {
  type ActionEvent,
  type ControllerState,
  type Job,
  type RowOverlay,
  INITIAL_STATE,
  reduce,
} from "./actionState";

const KEY = "Ctrl+Z";
const P = "p:hippo";

type Ev<T extends ActionEvent["type"]> = Extract<ActionEvent, { type: T }>;

const defer = (request: Ev<"defer">["request"]): ActionEvent => ({
  type: "defer",
  request,
  projectKey: P,
  undoKey: KEY,
});
const forget = (id = "m1") => defer({ kind: "forget", id });
const resolve = (keepId = "m1", loserId = "m2") => defer({ kind: "resolve", conflictId: 7, keepId, loserId });
const commit = (keepalive = false): ActionEvent => ({ type: "commit", keepalive });
const bound = (id: string | null): ActionEvent => ({ type: "drawerBound", id });
const settled = (job: Job, over: Partial<Ev<"settled">> = {}): ActionEvent => ({
  type: "settled",
  job,
  snapshotId: 2,
  taken: false,
  message: null,
  ...over,
});

/** The state after these events, each applied at `now` 0. */
const fold = (...events: ActionEvent[]): ControllerState =>
  events.reduce((s, e) => reduce(s, e, 0).state, INITIAL_STATE);

const rows = (s: ControllerState): string[] =>
  s.entries.map(({ owner, id, row }) => {
    const { action } = row;
    const what = action.kind === "pin" ? `pin:${action.pinned}` : action.kind;
    return `${owner} ${id} ${what} ${row.phase === "settled" ? `settled@${row.snapshotId}` : row.phase}`;
  });

function jobOf(s: ControllerState): Job {
  if (s.slot?.kind !== "deferred") throw new Error("no deferred job in the slot");
  return s.slot.job;
}

/** The deferred action sent with the drawer on `drawer`; its job is returned for the later settle. */
function sentJob(first: ActionEvent, drawer: string | null = "m1") {
  const queued = fold(bound(drawer), first);
  return { job: jobOf(queued), state: reduce(queued, commit(), 0).state };
}

describe("drawerBound and released: held rows follow the open drawer", () => {
  const heldResolve = () => {
    const { job, state } = sentJob(resolve("m1", "m2"), "m1");
    return reduce(state, settled(job), 0).state;
  };

  it("a release leaves another owner's entries on the same id", () => {
    const start = heldResolve();
    const both = reduce(start, forget("m1"), 0).state;
    expect(rows(reduce(both, { type: "released", id: "m1", snapshotId: 2 }, 0).state)).toEqual(["3 m1 forget pending"]);
  });
});

describe("types: states the lanes cannot hold", () => {
  it("rejects a wrong action in the forget lane and a stored resolved flag at compile time", () => {
    // @ts-expect-error
    const wrongInForget: RowOverlay = { forget: { phase: "pending", action: { kind: "wrong" } } };
    // @ts-expect-error
    const stored: RowOverlay = { resolved: true };
    expect([wrongInForget, stored]).toHaveLength(2);
  });
});
