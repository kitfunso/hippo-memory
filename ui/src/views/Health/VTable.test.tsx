import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { VTable } from "./VTable";

const COLUMNS = [{ key: "name", label: "Name", width: "1fr" }] as const;
const ROW = 44;
const HEAD = 45;
const VIEW = 300;

function stubGeometry() {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("vt") ? VIEW : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("vt-head") ? HEAD : 0;
  });
}

function mount(count = 100, empty: ReactNode = "nothing") {
  const onActivate = vi.fn();
  render(
    <VTable
      id="t"
      label="Rows"
      columns={COLUMNS}
      count={count}
      rowHeight={ROW}
      renderRow={(i) => <div role="gridcell">row {i}</div>}
      onActivate={onActivate}
      empty={empty}
    />,
  );
  const grid = screen.getByRole("grid", { name: "Rows" });
  // jsdom keeps scrollTop at 0, so back it with a plain value the hook can write.
  let top = 0;
  Object.defineProperty(grid, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
  return { grid, onActivate };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("VTable scroller", () => {

  it("picks the first visible row, not row 0, when the keyboard focuses the root", () => {
    stubGeometry();
    const { grid } = mount(400);
    grid.scrollTop = 200 * ROW + 10;
    fireEvent.scroll(grid);
    vi.spyOn(grid, "matches").mockImplementation((query) => query === ":focus-visible");

    fireEvent.focus(grid);

    expect(grid).toHaveAttribute("aria-activedescendant", "t-r201");
    expect(grid.scrollTop).toBe(200 * ROW + 10);
  });
});
