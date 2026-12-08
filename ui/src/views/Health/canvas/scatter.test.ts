import { describe, expect, it } from "vitest";
import type { ScatterGrid } from "../../../types";
import { MARGIN, type Plot, brushFromDrag, hitCell, maxCell, maxLogFor } from "./scatter";

const plot: Plot = { W: 600, H: 240, maxLog: Math.log10(121) };

describe("scatter geometry", () => {

  it("brushFromDrag clamps to the plot and orders the corners", () => {
    const b = brushFromDrag(plot, plot.W + 50, plot.H + 50, -20, -20);
    expect(b.a0).toBeCloseTo(0, 6);
    expect(b.s0).toBeCloseTo(0, 6);
    expect(b.s1).toBeCloseTo(1, 6);
    expect(b.a1).toBeGreaterThan(b.a0);
    expect(MARGIN.l).toBeGreaterThan(0);
  });

  it("hitCell sums only the layers that are on and misses outside the plot", () => {
    const blank = () => Array.from({ length: 64 * 32 }, () => 0);
    const cells: ScatterGrid["cells"] = [blank(), blank(), blank(), blank()];
    const grid: ScatterGrid = { mode: "grid", maxAgeDays: 120, cols: 64, rows: 32, cells };
    const gp: Plot = { ...plot, maxLog: maxLogFor(grid) };
    const cell = hitCell(grid, [true, true, true, true], gp, MARGIN.l + 2, MARGIN.t + 2);
    expect(cell).not.toBeNull();
    cells[2][(cell?.row ?? 0) * 64 + (cell?.col ?? 0)] = 7;
    expect(hitCell(grid, [true, true, true, true], gp, MARGIN.l + 2, MARGIN.t + 2)?.count).toBe(7);
    expect(hitCell(grid, [true, true, false, true], gp, MARGIN.l + 2, MARGIN.t + 2)?.count).toBe(0);
    expect(maxCell(grid, [true, true, true, true])).toBe(7);
    expect(hitCell(grid, [true, true, true, true], gp, 2, 2)).toBeNull();
  });
});
