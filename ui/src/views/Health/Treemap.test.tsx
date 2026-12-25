import { createRef, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { makeProject } from "../../testing/fixtures";
import { HOME_CAMERA } from "./canvas/camera";
import { tileName } from "./canvas/text";
import { Tip, type TipHandle } from "./Tip";
import { Treemap, type TreemapMemory } from "./Treemap";

function mount(search: { hits?: ReadonlyMap<string, number>; nameOnly?: boolean; live?: number } = {}) {
  const tip = createRef<TipHandle>();
  const memory: RefObject<TreemapMemory> = { current: { cam: HOME_CAMERA, selKey: null } };
  const projects = [makeProject("alpha", { live: search.live ?? 300 }), makeProject("beta", { live: search.live ?? 100 })];
  render(
    <>
      <Treemap projects={projects} hits={search.hits ?? null} nameOnly={search.nameOnly ?? false} query="alp" memory={memory} tip={tip} onOpen={vi.fn()} />
      <Tip ref={tip} />
    </>,
  );
  return screen.getByRole("application");
}

function tap(canvas: HTMLElement) {
  const at = { clientX: 40, clientY: 40, pointerType: "touch", button: 0 };
  fireEvent.pointerDown(canvas, at);
  fireEvent.pointerUp(canvas, at);
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 400));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Treemap tap tip", () => {
  it("counts matches for memory hits, and none when only the project's name matches", () => {
    const hits = new Map([["p:alpha", 300]]);
    tap(mount({ hits }));
    expect(screen.getByRole("tooltip").textContent).toContain('300 matches for "alp"');
    cleanup();
    tap(mount({ hits, nameOnly: true }));
    expect(screen.getByRole("tooltip").textContent).toContain("300 memories");
    expect(screen.getByRole("tooltip").textContent).not.toContain("match");
  });

  it("says 1 memory, not 1 memories, in the tip and to a screen reader", () => {
    const canvas = mount({ live: 1 });
    for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) fireEvent.keyDown(canvas, { key });
    expect(screen.getByTestId("treemap-live").textContent).toMatch(/, 1 memory,/);
    expect(screen.getByRole("tooltip").textContent).toContain("1 memory ·");
  });

  it("keeps the closable tap tip when the canvas takes pointer focus after pointerup", () => {
    const canvas = mount();
    tap(canvas);
    expect(screen.getByRole("button", { name: "Close tip" })).toBeInTheDocument();

    fireEvent.focus(canvas);
    expect(screen.getByRole("button", { name: "Close tip" })).toBeInTheDocument();
    expect(screen.getByTestId("treemap-live")).not.toBeEmptyDOMElement();
  });

  it("closes the tap tip with its Close button", () => {
    const canvas = mount();
    tap(canvas);
    fireEvent.focus(canvas);
    fireEvent.click(screen.getByRole("button", { name: "Close tip" }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("replaces the tap tip when an arrow key moves the selection", () => {
    const canvas = mount();
    tap(canvas);
    expect(screen.getByRole("button", { name: "Close tip" })).toBeInTheDocument();
    for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) fireEvent.keyDown(canvas, { key });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close tip" })).toBeNull();
  });
});

describe("Treemap label", () => {
  it("cuts a very long name on a wide tile, and drops one that leaves only a stub", () => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const long = "external-facing-checkout-and-payments-platform-monorepo-for-europe";
    expect(tileName(ctx, long, 210)).toBe("external-facing-checkout-and-payme…");
    expect(tileName(ctx, long, 90)).toBe("");
  });
});
