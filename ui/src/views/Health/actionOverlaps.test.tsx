import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { type Handler, json } from "../../testing/fixtures";
import { makeMemory, makeRow } from "../../testing/memories";
import { openHippo } from "../../testing/openHippo";

const FORGET = "/api/memory/m1/forget";
const WRONG = "/api/memory/m1/wrong";
const PIN = "/api/memory/m1/pin";
const RESOLVE_7 = "/api/conflicts/7/resolve";
const RESOLVE_8 = "/api/conflicts/8/resolve";
const other = (id: string, content: string) => ({ id, content, strength: 0.5, retrievals: 1 });
const C7 = { id: 7, reason: "contradicts", score: 0.9, other: other("m2", "other text") };
const C8 = { id: 8, reason: "overlaps", score: 0.8, other: other("m3", "third text") };

beforeEach(() => {
  window.history.replaceState(null, "", "#/");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A POST route that records what it gets and answers only when the test says so. */
function gate() {
  const seen: { body: string; keepalive: boolean }[] = [];
  const waiting: ((r: Response) => void)[] = [];
  const handler: Handler = (_url, init) => {
    seen.push({ body: String(init?.body ?? ""), keepalive: init?.keepalive === true });
    return new Promise<Response>((resolve) => waiting.push(resolve));
  };
  return { handler, seen, answer: (r: Response) => waiting.shift()?.(r) };
}

const STEPS = ["forget", "wrong", "keep", "weaken", "pin", "unpin"] as const;
type Step = (typeof STEPS)[number];

/** The drawer button each step presses; with two conflicts open the first match is conflict 7. */
const BUTTON = {
  forget: "Forget",
  wrong: "Mark wrong",
  keep: "Keep this one",
  weaken: "Keep the other",
  pin: "Pin",
  unpin: "Unpin",
} satisfies Record<Step, string>;

/** m1 sits in two conflicts (with m2 and m3) and every action route holds its answer until the test gives it. */
interface SubjectOpts {
  pinned?: boolean;
  snapshot?: () => number;
  m1?: Handler;
  extra?: Record<string, Handler>;
}

function openSubject(opts: SubjectOpts = {}) {
  const pinned = opts.pinned === true;
  const gates = { forget: gate(), wrong: gate(), pin: gate(), r7: gate(), r8: gate(), m2wrong: gate() };
  const rows = [makeRow("m1", { inConflict: true, pinned }), makeRow("m2"), makeRow("m3")];
  const m1: Handler = opts.m1 ?? (() => json(makeMemory("m1", { pinned, conflicts: [C7, C8] })));
  const view = openHippo(rows, {
    snapshot: opts.snapshot,
    extra: {
      "/api/memory/m1": m1,
      [FORGET]: gates.forget.handler,
      [WRONG]: gates.wrong.handler,
      [PIN]: gates.pin.handler,
      [RESOLVE_7]: gates.r7.handler,
      [RESOLVE_8]: gates.r8.handler,
      "/api/memory/m2/wrong": gates.m2wrong.handler,
      ...opts.extra,
    },
  });
  const { forget, wrong, r7, pin } = gates;
  const posts = { forget, wrong, keep: r7, weaken: r7, pin, unpin: pin };
  const postFor = (step: Step) => posts[step];
  return { ...view, gates, postFor };
}

const toast = () => document.querySelector<HTMLElement>(".toast")!;
const grid = () => screen.getByRole("grid", { name: "Memories" });
const rowOf = (id: string) => within(grid()).getByText(`memory ${id}`).closest<HTMLElement>("[role=row]")!;
const dialogOf = (id: string) => screen.queryByRole("dialog", { name: new RegExp(`Memory ${id}`) });
const texts = (nodes: Iterable<Element>): string[] => [...nodes].map((n) => n.textContent ?? "");
const chips = (id: string): string[] => texts(rowOf(id).querySelectorAll(".flag"));
const ctrlZ = () => fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });

async function openDrawer(id = "m1") {
  const cell = await within(await screen.findByRole("grid", { name: "Memories" })).findByText(`memory ${id}`);
  fireEvent.click(cell.closest("[role=row]")!);
  const dialog = await screen.findByRole("dialog", { name: new RegExp(`Memory ${id}`) });
  await within(dialog).findByRole("button", { name: "Forget" });
  return dialog;
}

/** Presses a step's button in the open drawer; Forget closes the drawer, as in the app. */
function press(step: Step, id = "m1") {
  const dialog = dialogOf(id)!;
  fireEvent.click(within(dialog).getAllByRole("button", { name: BUTTON[step] })[0]);
}

/** The same press, opening the drawer on m1 first when a Forget closed it. */
async function perform(step: Step) {
  if (dialogOf("m1") === null) await openDrawer();
  press(step);
}

interface Seen {
  chips: string[];
  forgetting: boolean;
  flags: string[];
  pin: string;
  pressed: string;
  boxes: number;
  wrongOff: boolean;
}

/** What the row of m1 and its drawer show right now. */
async function seen(): Promise<Seen> {
  const dialog = dialogOf("m1") ?? (await openDrawer());
  const pin = within(dialog).getByRole("button", { name: /^(Pin|Unpin)$/ });
  return {
    chips: chips("m1"),
    forgetting: rowOf("m1").classList.contains("forgetting"),
    flags: texts(dialog.querySelectorAll(".dr-flags span")).filter((t) => t === "pinned" || t === "wrong"),
    pin: pin.textContent ?? "",
    pressed: pin.getAttribute("aria-pressed") ?? "",
    boxes: dialog.querySelectorAll(".cfbox").length,
    wrongOff: within(dialog).getByRole<HTMLButtonElement>("button", { name: "Mark wrong" }).disabled,
  };
}

const present = (...labels: (string | false)[]): string[] => labels.filter((l): l is string => l !== false);

/** What the base shows for m1 after these steps: each fact is its own lane and the later pin step wins the pin lane. */
function expected(steps: Step[], startsPinned: boolean): Seen {
  const lastPin = steps.filter((s) => s === "pin" || s === "unpin").at(-1);
  const pinned = lastPin === undefined ? startsPinned : lastPin === "pin";
  const resolves = steps.filter((s) => s === "keep" || s === "weaken").length;
  const wrong = steps.includes("wrong");
  return {
    chips: present(
      pinned && "pinned",
      resolves === 0 && "conflict",
      wrong && "wrong",
      steps.includes("keep") && "kept",
      steps.includes("weaken") && "weakened",
      steps.includes("forget") && "forgetting",
    ),
    forgetting: steps.includes("forget"),
    flags: present(pinned && "pinned", wrong && "wrong"),
    pin: pinned ? "Unpin" : "Pin",
    pressed: String(pinned),
    boxes: 2 - resolves,
    wrongOff: wrong,
  };
}

/** Fake setTimeout and clearTimeout, with `Date.now` moved in step so a pause measures the same time the timers run. */
function fakeClock() {
  let t = 1_700_000_000_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(Date, "now").mockImplementation(() => t);
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    },
    flush: () =>
      act(async () => {
        for (let i = 0; i < 8; i++) {
          t += 5;
          await vi.advanceTimersByTimeAsync(5);
        }
      }),
  };
}

describe("overlaps: every pair of actions on one memory shows both facts, in both orders", () => {
  const pairs = STEPS.flatMap((a) => STEPS.filter((b) => b !== a).map((b): [Step, Step] => [a, b]));

  it.each(pairs)("%s, then %s", async (a, b) => {
    const startsPinned = a === "unpin" || (b === "unpin" && a !== "pin");
    openSubject({ pinned: startsPinned });
    await openDrawer();
    await perform(a);
    await perform(b);
    expect(await seen()).toEqual(expected([a, b], startsPinned));
  });
});

describe("overlaps: notices and Ctrl+Z", () => {
  it("queues notices behind an Undo window in order, and Ctrl+Z is swallowed only while an Undo shows", async () => {
    const { gates } = openSubject();
    await openDrawer();
    const clock = fakeClock();
    press("pin");
    press("wrong");
    await clock.flush();
    gates.pin.answer(json({ error: "pin failed" }, 500));
    press("forget");
    await clock.flush();
    gates.wrong.answer(json({ error: "wrong failed" }, 500));
    await clock.flush();

    expect(toast()).toHaveTextContent("Forgetting memory");
    expect(toast()).not.toHaveTextContent("failed");
    clock.advance(5000);
    expect(toast()).toHaveTextContent("Forgetting memory");

    expect(ctrlZ()).toBe(false);
    expect(toast()).toHaveTextContent("pin failed");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(ctrlZ()).toBe(true);

    clock.advance(5900);
    expect(toast()).toHaveTextContent("pin failed");
    clock.advance(200);
    expect(toast()).toHaveTextContent("wrong failed");
    clock.advance(6100);
    expect(toast()).toHaveAttribute("hidden");
    expect(gates.forget.seen).toHaveLength(0);
  });
});
