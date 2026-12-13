import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchOverview,
  memoryPageQueryString,
  postPin,
} from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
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

describe("requests", () => {
  it("a read and a pin the server never answers fail with a timeout after 130 s", async () => {
    vi.useFakeTimers();
    stubHungServer();
    const pin = postPin("m1", true).catch((err: Error) => err);
    const read = fetchOverview().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await pin).toMatchObject({ name: "TimeoutError" });
    expect(await read).toMatchObject({ name: "TimeoutError" });
  });

  it("a read the caller cancels before the deadline fails as a cancel", async () => {
    stubHungServer();
    const caller = new AbortController();
    const read = fetchOverview({ signal: caller.signal });
    caller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });

  it("works in a browser without AbortSignal.timeout and AbortSignal.any", async () => {
    const missing = (): never => {
      throw new TypeError("not a function");
    };
    vi.spyOn(AbortSignal, "timeout").mockImplementation(missing);
    vi.spyOn(AbortSignal, "any").mockImplementation(missing);
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ projects: [] }) }));
    await expect(fetchOverview({ signal: new AbortController().signal })).resolves.toEqual({ projects: [] });
  });
});
