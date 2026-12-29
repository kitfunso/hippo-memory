import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { json, makeOverview, makeProject } from "../../testing/fixtures";
import { counted, makeRows, openHippo } from "../../testing/openHippo";

const FORGET = "/api/memory/m1/forget";

beforeEach(() => {
  window.history.replaceState(null, "", "#/");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openDrawer() {
  fireEvent.click((await screen.findByText("memory m1")).closest("[role=row]")!);
  await screen.findByRole("button", { name: "Forget" });
}

const toast = () => document.querySelector<HTMLElement>(".toast")!;

describe("actions: forget", () => {

  it("holds the timer while the pointer is over the toast", async () => {
    const forget = counted(() => ({ ok: true, id: "m1" }));
    openHippo(makeRows(2), { extra: { [FORGET]: forget.handler } });
    await openDrawer();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    fireEvent.mouseEnter(toast());
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(forget.seen).toHaveLength(0);
    fireEvent.mouseLeave(toast());
    act(() => {
      vi.advanceTimersByTime(6100);
    });
    vi.useRealTimers();
    await waitFor(() => expect(forget.seen).toHaveLength(1));
  });

  it("says when the words stay in the store's file until the next sleep", async () => {
    const forget = counted(() => ({ ok: true, id: "m1", fileCleanLater: [{ store: "global", reason: "busy" }] }));
    openHippo(makeRows(2), { extra: { [FORGET]: forget.handler } });
    await openDrawer();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    act(() => {
      vi.advanceTimersByTime(6100);
    });
    vi.useRealTimers();
    await screen.findByText(/can hold the words until the next hippo sleep --global/);
  });

  it("goes to the overview when a forget leaves the project empty", async () => {
    const forget = counted(() => ({ ok: true, id: "m1" }));
    const empty = makeProject("hippo", { live: 0, atRisk: 0 });
    openHippo(makeRows(1), { extra: { [FORGET]: forget.handler } });
    await openDrawer();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === FORGET) return forget.handler(url, init);
      return json({ ...makeOverview([empty]), snapshotId: 2 });
    });
    act(() => {
      vi.advanceTimersByTime(6100);
    });
    vi.useRealTimers();

    await waitFor(() => expect(window.location.hash).toBe("#/"));
  });
});

describe("actions: overlay ownership and page restore", () => {

  it("drops row flags and refetches the overview when the page returns from the back-forward cache", async () => {
    const forget = counted(() => ({ ok: true, id: "m1" }));
    const { calls } = openHippo(makeRows(2), { extra: { [FORGET]: forget.handler } });
    await openDrawer();
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => expect(forget.seen).toHaveLength(1));
    const overviewBefore = calls.filter((c) => c === "/api/overview").length;

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(document.querySelector(".forgetting")).not.toBeNull();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await waitFor(() => expect(document.querySelector(".forgetting")).toBeNull());
    await waitFor(() => expect(calls.filter((c) => c === "/api/overview").length).toBe(overviewBefore + 1));
  });
});
