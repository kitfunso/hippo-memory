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

/** A server that never answers; like WebKit, fetch rejects every abort as a plain AbortError. */
function stubHungServer(): void {
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
}

// jsdom runs AbortSignal.timeout on a timer that fake timers cannot advance.
function stubTimeout(fires: boolean) {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    if (fires) setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 0);
    return controller.signal;
  });
}

describe("requests", () => {
  it("a read and a pin the server never answers fail with a timeout, so neither waits forever", async () => {
    stubHungServer();
    const timeout = stubTimeout(true);
    await expect(postPin("m1", true)).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(fetchOverview()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledWith(130_000);
  });

  it("a read the caller cancels before the deadline fails as a cancel", async () => {
    stubHungServer();
    stubTimeout(false);
    const caller = new AbortController();
    const read = fetchOverview({ signal: caller.signal });
    caller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });
});
