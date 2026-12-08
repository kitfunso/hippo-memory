import { afterEach, describe, expect, it, vi } from "vitest";
import {
  memoryPageQueryString,
} from "./client";

afterEach(() => vi.unstubAllGlobals());

describe("memoryPageQueryString", () => {

  it("sends a subset of layers in a fixed order", () => {
    expect(memoryPageQueryString({ layers: ["trace", "buffer"] })).toBe("?layers=buffer%2Ctrace");
  });
});
