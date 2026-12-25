import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../../App";
import { type Handler, fetchRouter, json, makeDetail, makeOverview, makeProject, stubPhone } from "../../testing/fixtures";
import { makeMemory, makePage, makePointsDetail, makeRow, pageHandler } from "../../testing/memories";
import { makeRows, openHippo } from "../../testing/openHippo";
import { maxLogFor, plotX, plotY } from "./canvas/scatter";

const MEMORIES = "/api/projects/p%3Ahippo/memories";

beforeEach(() => {
  window.history.replaceState(null, "", "#/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "matchMedia");
});

async function rowOf(text: string): Promise<HTMLElement> {
  const row = (await screen.findByText(text)).closest<HTMLElement>("[role=row]");
  if (!row) throw new Error(`no row holds ${text}`);
  return row;
}

describe("ProjectView: table and drawer", () => {

  it("T13: the desktop drawer is non-modal, so table rows stay focusable and arrow keys swap the memory", async () => {
    openHippo(makeRows(3));
    fireEvent.click(await rowOf("memory m1"));
    const drawer = await screen.findByRole("dialog", { name: /Memory m1/ });
    expect(drawer).not.toHaveAttribute("inert");

    const grid = screen.getByRole("grid", { name: "Memories" });
    grid.focus();
    expect(grid).toHaveFocus();
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    await waitFor(() => expect(window.location.hash).toBe("#/p/p%3Ahippo/m/m2"));
    expect(await screen.findByRole("dialog", { name: /Memory m2/ })).toBeInTheDocument();
    expect(grid.closest("[inert]")).toBeNull();
  });

  it("says never for the last use of a memory that was never used", async () => {
    openHippo([makeRow("m1", { retrievals: 0 })], { extra: { "/api/memory/m1": () => json(makeMemory("m1", { retrievals: 0 })) } });
    const row = await rowOf("memory m1");
    expect(within(row).getByText("never")).toBeInTheDocument();
    fireEvent.click(row);
    const drawer = await screen.findByRole("dialog", { name: /Memory m1/ });
    expect(await within(drawer).findByText("never")).toBeInTheDocument();
  });

  it("shows No memories match with Clear filters, and Clear filters restores the list", async () => {
    const all = makeRows(2);
    const handler: Handler = (url) => json(makePage(url.searchParams.get("chip") === "pinned" ? [] : all, 0, 100));
    openHippo(all, { extra: { [MEMORIES]: handler } });
    await screen.findByText("memory m1");
    fireEvent.click(screen.getByRole("button", { name: /^Pinned/ }));
    expect(await screen.findByText("No memories match")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("memory m1")).toBeInTheDocument();
  });

  it("retries a failed page from its row", async () => {
    let fail = true;
    const handler: Handler = (url) => {
      if (!fail) return pageHandler(makeRows(2))(url);
      fail = false;
      return json({ error: "page failed" }, 500);
    };
    openHippo(makeRows(2), { extra: { [MEMORIES]: handler } });
    expect(await screen.findByText("page failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("memory m1")).toBeInTheDocument();
  });

  it("refetches the table and shows the new rows when a refresh reports a newer snapshot", async () => {
    let snap = 1;
    const first = makeRows(3);
    const second = [makeRow("m1", { content: "memory m1 edited" }), ...first.slice(1)];
    const handler: Handler = (url) => pageHandler(snap === 1 ? first : second, () => snap)(url);
    const { calls } = openHippo(first, { snapshot: () => snap, extra: { [MEMORIES]: handler } });
    await rowOf("memory m1");
    const pagesBefore = calls.filter((c) => c.startsWith(`${MEMORIES}?`)).length;

    snap = 2;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("memory m1 edited")).toBeInTheDocument();
    expect(calls.filter((c) => c.startsWith(`${MEMORIES}?`)).length).toBeGreaterThan(pagesBefore);
  });

  it("a dead memory link goes back to the project and toasts without Undo", async () => {
    openHippo(makeRows(2), { memoryId: "gone", extra: { "/api/memory/gone": () => json({ error: "not found" }, 404) } });
    await waitFor(() => expect(window.location.hash).toBe("#/p/p%3Ahippo"));
    const toast = await screen.findByText("That memory was forgotten or merged");
    expect(toast.closest("[role=status]")).not.toHaveAttribute("hidden");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

describe("ProjectView: search", () => {
  function searchFor(q: string, nameMatches: { key: string; name: string; live: number }[], hits: Record<string, number>) {
    const hippo = makeProject("hippo", { live: 3, atRisk: 0 });
    const { stub, calls } = fetchRouter({
      "/api/overview": () => json(makeOverview([hippo])),
      "/api/search": () => json({ snapshotId: 1, q, total: 1, hits, nameMatches }),
      "/api/projects/p%3Ahippo": () => json(makeDetail(hippo)),
      [MEMORIES]: pageHandler(makeRows(1)),
    });
    vi.stubGlobal("fetch", stub);
    render(<App />);
    return calls;
  }

  async function pick(q: string, option: RegExp) {
    await screen.findByText("Total memories");
    fireEvent.change(screen.getByRole("combobox", { name: "Search memories" }), { target: { value: q } });
    const results = within(await screen.findByRole("listbox", { name: "Search results" }));
    fireEvent.mouseDown(await results.findByRole("option", { name: option }, { timeout: 2000 }));
    expect(await screen.findByRole("heading", { level: 1, name: "hippo" })).toBeInTheDocument();
  }

  it("picking a project by its name opens it with the query cleared, so its memories are not filtered by the name", async () => {
    const calls = searchFor("hipp", [{ key: "p:hippo", name: "hippo", live: 3 }], {});
    await pick("hipp", /hippo/);
    await waitFor(() => expect(calls.some((c) => c.startsWith(`${MEMORIES}?`))).toBe(true));
    expect(calls.some((c) => c.startsWith(`${MEMORIES}?`) && c.includes("q="))).toBe(false);
    expect(screen.queryByRole("button", { name: /^Clear search/ })).toBeNull();
  });

  it("picking a project by its memory hits keeps the query and filters its table", async () => {
    const calls = searchFor("needle", [], { "p:hippo": 1 });
    await pick("needle", /hippo/);
    await waitFor(() => expect(calls.some((c) => c.startsWith(`${MEMORIES}?`) && c.includes("q=needle"))).toBe(true));
    expect(screen.getByRole("button", { name: "Clear search needle" })).toBeInTheDocument();
  });

  it("does not open a project on the Enter that accepts a word from an input method", async () => {
    searchFor("needle", [], { "p:hippo": 1 });
    await screen.findByText("Total memories");
    const box = screen.getByRole("combobox", { name: "Search memories" });
    fireEvent.change(box, { target: { value: "needle" } });
    await screen.findByRole("option", { name: /hippo/ }, { timeout: 2000 });
    const before = window.location.hash;
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(window.location.hash).toBe(before);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("heading", { level: 1, name: "hippo" })).toBeInTheDocument();
  });

  it("offers the memory hits of a project whose name also matches", async () => {
    const calls = searchFor("hipp", [{ key: "p:hippo", name: "hippo", live: 3 }], { "p:hippo": 1 });
    await pick("hipp", /^Memories/);
    await waitFor(() => expect(calls.some((c) => c.startsWith(`${MEMORIES}?`) && c.includes("q=hipp"))).toBe(true));
  });
});

describe("ProjectView: scatter", () => {
  const stubRect = () =>
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 240, width: 600, height: 240, toJSON: () => ({}) });

  async function openScatter() {
    stubRect();
    const hippo = makeProject("hippo", { live: 1, atRisk: 0 });
    const detail = makePointsDetail(hippo, [[10, 0.5, 2, 1]], ["m1"]);
    openHippo(makeRows(1), { extra: { "/api/projects/p%3Ahippo": () => json(detail) } });
    const canvas = await waitFor(() => {
      const el = document.querySelector<HTMLCanvasElement>("canvas.ov");
      if (!el) throw new Error("scatter overlay canvas not rendered yet");
      return el;
    });
    const plot = { W: 600, H: 240, maxLog: maxLogFor(detail.scatter) };
    const at = { clientX: plotX(plot, 10), clientY: plotY(plot, 0.5), pointerType: "touch", button: 0 };
    return {
      tap: () => {
        fireEvent.pointerDown(canvas, at);
        fireEvent.pointerUp(canvas, at);
      },
    };
  }

  it("T8: on touch the first tap shows the tip and the second tap on the same point opens the memory", async () => {
    const { tap } = await openScatter();
    tap();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("m1");
    expect(screen.getByRole("button", { name: "Close tip" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/p/p%3Ahippo");

    tap();
    await waitFor(() => expect(window.location.hash).toBe("#/p/p%3Ahippo/m/m1"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("T8: tapping elsewhere closes the tip", async () => {
    const { tap } = await openScatter();
    tap();
    await screen.findByRole("tooltip");
    fireEvent.pointerDown(screen.getByRole("heading", { level: 1, name: "hippo" }), { pointerType: "touch" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  it("N selected counts the rows before the chip and keeps its value while a page loads", async () => {
    stubRect();
    const all = makeRows(7);
    let releasePinned: (() => void) | null = null;
    const handler: Handler = (url) => {
      if (url.searchParams.get("chip") !== "pinned") return json(makePage(all, 0, 100));
      return new Promise<Response>((resolve) => {
        releasePinned = () => resolve(json({ ...makePage(all, 0, 100), total: 1, rows: all.slice(0, 1) }));
      });
    };
    const drawn: string[] = [];
    const saved = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
    const real: (this: HTMLCanvasElement, id: string) => CanvasRenderingContext2D = saved?.value;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value(this: HTMLCanvasElement, id: string) {
        const ctx = real.call(this, id);
        return Object.assign(Object.create(ctx), { fillText: (text: string) => void drawn.push(text) });
      },
    });
    const lastSelected = () => drawn.filter((t) => t.endsWith(" selected")).at(-1);
    try {
      openHippo(all, { extra: { [MEMORIES]: handler } });
      await screen.findByText("memory m1");
      fireEvent.click(screen.getByText("Filter by age and strength"));
      fireEvent.change(screen.getByLabelText("Age from, days"), { target: { value: "5" } });
      await waitFor(() => expect(lastSelected()).toBe("7 selected"));

      fireEvent.click(screen.getByRole("button", { name: /^Pinned/ }));
      await waitFor(() => expect(releasePinned).not.toBeNull());
      expect(lastSelected()).toBe("7 selected");
      await act(async () => releasePinned?.());
      await waitFor(() => expect(screen.queryByText("memory m2")).toBeNull());
      expect(lastSelected()).toBe("7 selected");
    } finally {
      if (saved) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", saved);
    }
  });

  it("describes the scatter for screen readers and binds the number inputs to the filter", async () => {
    stubRect();
    const { calls } = openHippo(makeRows(2));
    const img = await screen.findByRole("img", { name: "Memory age against strength" });
    expect(document.getElementById(img.getAttribute("aria-describedby") ?? "")?.textContent).not.toBe("");

    fireEvent.click(screen.getByText("Filter by age and strength"));
    fireEvent.change(screen.getByLabelText("Age from, days"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Strength to"), { target: { value: "0.4" } });
    await waitFor(() => expect(calls.some((c) => c.includes("amin=5") && c.includes("smax=0.4"))).toBe(true), { timeout: 2000 });
  });
});

describe("ProjectView: phone", () => {

  it("traps Tab inside the modal sheet and releases the body scroll lock when it closes", async () => {
    stubPhone();
    openHippo(makeRows(2));
    const list = await screen.findByRole("listbox", { name: "Memories" });
    fireEvent.click((await within(list).findAllByRole("option"))[0]);
    const sheet = await screen.findByRole("dialog", { name: /Memory m1/ });
    await within(sheet).findByRole("button", { name: "Forget" });
    expect(document.body.style.overflow).toBe("hidden");

    const items = Array.from(sheet.querySelectorAll<HTMLElement>("button:not([disabled])"));
    const [first, last] = [items[0], items[items.length - 1]];
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(window.location.hash).toBe("#/p/p%3Ahippo"));
    expect(document.body.style.overflow).toBe("");
  });
});
