import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { json } from "../../testing/fixtures";
import { makeLesson } from "../../testing/lessons";
import { makeMemory } from "../../testing/memories";
import { lessonRow, openLessons } from "../../testing/openLessons";

const mistake = (id: string, cameBack: { times: number; sessions: number } | null) =>
  makeLesson(id, { origin: "mistake", cameBack });

const fixture = () => [
  makeLesson("w1", { retrievals: 3 }),
  makeLesson("w2", { retrievals: 1 }),
  makeLesson("w3", { retrievals: 0 }),
  mistake("f1", { times: 4, sessions: 3 }),
  mistake("f2", { times: 0, sessions: 0 }),
  mistake("f3", null),
  makeLesson("a1", { origin: "auto", sourceWords: "session summary" }),
  makeLesson("a2", { origin: "auto", sourceWords: "merge of related memories" }),
];

const manyRows = (n: number) => Array.from({ length: n }, (_, i) => makeLesson(`m${i + 1}`));
const link = (id: string) => screen.getByRole("link", { name: `lesson ${id}` });
const chip = (name: RegExp) => screen.getByRole("button", { name });
const hashNow = () => window.location.hash;

beforeEach(() => {
  window.history.replaceState(null, "", "#/lessons");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Lessons: window and chips", () => {

  it("focus stays on the chip while the new key loads, and the kept rows are busy", async () => {
    const view = openLessons(fixture());
    await screen.findByText("lesson w1");
    const target = chip(/^Found automatically/);
    target.focus();
    const reload = view.hold();

    fireEvent.click(target);
    await waitFor(() => expect(view.reads()).toBe(2));
    expect(target).toHaveFocus();
    expect(chip(/^Found automatically/)).toBe(target);
    expect(target).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status")).toHaveTextContent("Loading lessons…");
    expect(document.querySelector("ul.ls-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("lesson w1")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Lesson kinds" })).toBeInTheDocument();

    reload.open();
    await screen.findByText("lesson a1");
    expect(target).toHaveFocus();
    expect(document.querySelector("ul.ls-list")).not.toHaveAttribute("aria-busy");
  });
});

describe("Lessons: Pin and Forget", () => {

  it("a settle that lands after a page at the same snapshot still releases the row", async () => {
    const view = openLessons([makeLesson("m1")], { pinSticks: false });
    await screen.findByText("lesson m1");
    const settle = view.holdOverview();

    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(screen.getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(view.calls.filter((c) => c === "/api/overview")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(view.calls.filter((c) => c.includes("fresh=1"))).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Refreshing…" })).toBeNull());
    expect(screen.getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");

    settle.open();
    expect(await screen.findByRole("button", { name: "Pin" })).toHaveAttribute("aria-pressed", "false");
  });

  it("the row stays struck between the settle and the reload, then it is gone and focus moves to the next row's link", async () => {
    const view = openLessons(manyRows(3));
    await screen.findByText("lesson m2");
    const row = lessonRow("m2");
    within(row).getByRole("button", { name: "Forget" }).focus();
    const reload = view.hold();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(within(row).getByRole("button", { name: "Forget" }));
    act(() => {
      vi.advanceTimersByTime(6100);
    });
    vi.useRealTimers();
    await waitFor(() => expect(view.reads()).toBe(2));
    expect(row).toHaveClass("forgetting");
    expect(row).toBeInTheDocument();

    reload.open();
    await waitFor(() => expect(screen.queryByText("lesson m2")).toBeNull());
    await waitFor(() => expect(link("m3")).toHaveFocus());
    expect(document.querySelectorAll("li.ls-row")).toHaveLength(2);
  });
});

describe("Lessons: Copy guard prompt", () => {
  it("copies the lesson with its id, says when the text is cut short, and says so when the browser refuses", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { ...window.navigator, clipboard: { writeText } });
    openLessons([
      makeLesson("r1", { origin: "rule", content: "never edit CHANGELOG.md by hand" }),
      makeLesson("r2", { origin: "rule", truncated: true }),
      makeLesson("r3"),
    ]);
    await screen.findByText("never edit CHANGELOG.md by hand");
    const button = (id: string) => within(lessonRow(id)).getByRole("button", { name: "Copy guard prompt" });

    fireEvent.click(button("r1"));
    expect(await within(lessonRow("r1")).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    const whole = writeText.mock.calls[0]?.[0];
    expect(whole).toContain("hippo memory r1");
    expect(whole).toContain("<correction>\nnever edit CHANGELOG.md by hand\n</correction>");
    expect(whole).not.toContain("cut short");

    fireEvent.click(button("r2"));
    expect(await within(lessonRow("r2")).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText.mock.calls[1]?.[0]).toContain("Read all of it first with `hippo inspect r2`");

    writeText.mockRejectedValueOnce(new Error("refused"));
    fireEvent.click(button("r3"));
    expect(await within(lessonRow("r3")).findByRole("button", { name: "Could not copy" })).toBeInTheDocument();
  });
});

describe("Lessons: Show more", () => {
  it("raises the limit by 50, focuses the first new row's link, and a Forget on row 60 leaves no id twice", async () => {
    const view = openLessons(manyRows(120));
    await screen.findByText("lesson m50");
    expect(screen.queryByText("lesson m51")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByRole("button", { name: "Loading…" })).toBeEnabled();
    await screen.findByText("lesson m100");
    await waitFor(() => expect(link("m51")).toHaveFocus());
    expect(view.calls.filter((c) => c.startsWith("/api/lessons")).map((c) => /limit=(\d+)/.exec(c)?.[1])).toEqual(["50", "100"]);

    within(lessonRow("m60")).getByRole("button", { name: "Forget" }).focus();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(within(lessonRow("m60")).getByRole("button", { name: "Forget" }));
    act(() => {
      vi.advanceTimersByTime(6100);
    });
    vi.useRealTimers();
    await waitFor(() => expect(screen.queryByText("lesson m60")).toBeNull());
    await screen.findByText("lesson m101");

    const ids = [...document.querySelectorAll("[data-lesson-id]")].map((el) => el.getAttribute("data-lesson-id"));
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    await waitFor(() => expect(link("m61")).toHaveFocus());
  });
});

describe("Lessons: states", () => {

  it("an empty 7-day window offers the last 30 days, and an empty 30-day window does not", async () => {
    openLessons([]);
    expect(await screen.findByText("No lessons in the last 7 days.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the last 30 days" }));
    expect(await screen.findByText("No lessons in the last 30 days.")).toBeInTheDocument();
    expect(hashNow()).toBe("#/lessons?days=30");
    expect(screen.queryByRole("button", { name: "Show the last 30 days" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

describe("Lessons: Refresh", () => {
  it("reads once with fresh=1, says Refreshing while it loads, stays enabled and shows the new rows", async () => {
    const view = openLessons([makeLesson("m1")]);
    await screen.findByText("lesson m1");
    view.setRows([makeLesson("m1"), makeLesson("m2")]);
    const slow = view.hold();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const busy = await screen.findByRole("button", { name: "Refreshing…" });
    expect(busy).toBeEnabled();
    expect(screen.getAllByRole("button", { name: /^refresh/i })).toHaveLength(1);

    slow.open();
    expect(await screen.findByText("lesson m2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    expect(view.calls.filter((c) => c.includes("fresh=1"))).toHaveLength(1);
    expect(view.reads()).toBe(2);
  });
});

describe("Lessons: focus after the drawer", () => {
  const drawerRoutes = { "/api/memory/m3": () => json(makeMemory("m3")), "/api/memory/m2": () => json(makeMemory("m2")) };

  it("goes to the opened row's link when it is shown, and to the heading when it is not", async () => {
    const view = openLessons(manyRows(3), { extra: drawerRoutes });
    await screen.findByText("lesson m3");

    fireEvent.click(link("m3"));
    await waitFor(() => expect(hashNow()).toBe("#/p/p%3Ahippo/m/m3"));
    window.history.back();
    await waitFor(() => expect(link("m3")).toHaveFocus());

    fireEvent.click(link("m2"));
    await waitFor(() => expect(hashNow()).toBe("#/p/p%3Ahippo/m/m2"));
    view.setRows([makeLesson("m1")]);
    window.history.back();
    await screen.findByText("lesson m1");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Lessons" })).toHaveFocus());
  });
});

describe("Lessons: dates", () => {
  it("shows the day of the reader's clock, in the row and in the drawer", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const created = "2026-11-29T02:00:00.000Z";
    openLessons([makeLesson("m1", { created })], { extra: { "/api/memory/m1": () => json(makeMemory("m1", { created, lastRetrieved: created })) } });
    await screen.findByText("lesson m1");
    expect(lessonRow("m1").textContent).toContain("28 Nov");
    fireEvent.click(link("m1"));
    expect(await screen.findAllByText("2026-11-28")).toHaveLength(2);
  });
});
