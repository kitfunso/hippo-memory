import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchOverview,
  memoryPageQueryString,
  postPin,
} from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("memoryPageQueryString", () => {

  it("sends a subset of layers in a fixed order", () => {
    expect(memoryPageQueryString({ layers: ["trace", "buffer"] })).toBe("?layers=buffer%2Ctrace");
  });
});

describe("requests", () => {
  it("a read and a pin the server never answers fail with a timeout, so neither waits forever", async () => {
    // jsdom runs AbortSignal.timeout on a timer that fake timers cannot advance.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 0);
      return controller.signal;
    });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))));
    await expect(postPin("m1", true)).rejects.toMatchObject({ name: "TimeoutError" });
    const caller = new AbortController();
    await expect(fetchOverview({ signal: caller.signal })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledWith(130_000);
  });
});
