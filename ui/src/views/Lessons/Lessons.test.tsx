import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type Handler, json } from "../../testing/fixtures";
import { makeLesson, makeLessonsPage } from "../../testing/lessons";
import { makeMemory } from "../../testing/memories";
import { lessonRow, newGate, openLessons } from "../../testing/openLessons";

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
const toast = () => document.querySelector<HTMLElement>(".toast")!;
const link = (id: string) => screen.getByRole("link", { name: `lesson ${id}` });
const chip = (name: RegExp) => screen.getByRole("button", { name });
const hashNow = () => window.location.hash;

beforeEach(() => {
  window.history.replaceState(null, "", "#/lessons");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Lessons: tally and rows", () => {
  it("shows the counts on the chips, the summary, the help lines and the rows without the automatic ones", async () => {
    openLessons(fixture());
    expect(await screen.findByText("lesson w1")).toBeInTheDocument();

    const group = screen.getByRole("group", { name: "Lesson kinds" });
    const names = within(group).getAllByRole("button").map((b) => b.textContent);
    expect(names).toEqual(["Rules you stated 0", "Failed commands 3", "Saved on purpose 3", "From teammates 0", "Found automatically 2"]);
    expect(within(group).getByRole("button", { name: "Found automatically 2" })).toHaveAttribute("aria-pressed", "false");
    expect(within(group).getByRole("button", { name: "Failed commands 3" })).toHaveAttribute("aria-pressed", "true");

    expect(screen.getByText("3 failed commands learned in this window. 2 have a failure record. 1 came back in a later session.")).toBeInTheDocument();
    expect(screen.getByText(/^Pin a lesson to approve it\. Pinned memories never decay\./)).toBeInTheDocument();
    expect(
      screen.getByText("Forget deletes a lesson after 6 seconds. Its text cannot be brought back. A failed command that fails again teaches its lesson again."),
    ).toBeInTheDocument();
    expect(document.querySelectorAll("li.ls-row")).toHaveLength(6);
    expect(screen.queryByText("lesson a1")).toBeNull();
  });

  it("words each row's meta line, with the orange note only when a mistake came back", async () => {
    openLessons(fixture());
    await screen.findByText("lesson w1");

    expect(lessonRow("w1").querySelector(".ls-meta")).toHaveTextContent("29 Nov · hippo · recalled 3 times");
    expect(lessonRow("w2").querySelector(".ls-meta")).toHaveTextContent("recalled 1 time");
    expect(lessonRow("w3").querySelector(".ls-meta")).toHaveTextContent("not recalled yet");
    expect(lessonRow("f1").querySelector(".ls-meta")).toHaveTextContent("recalled 3 times · came back 4 times in 3 later sessions");
    expect(lessonRow("f1").querySelector(".ls-back")).toHaveTextContent("came back 4 times in 3 later sessions");
    expect(lessonRow("f2").querySelector(".ls-meta")).toHaveTextContent("came back 0 times");
    expect(lessonRow("f2").querySelector(".ls-back")).toBeNull();
    expect(lessonRow("f3").querySelector(".ls-meta")).toHaveTextContent("no failure record");
    expect(lessonRow("f3").querySelector(".ls-meta")).not.toHaveTextContent("came back");
    expect(lessonRow("f1").querySelector(".ls-tag")).toHaveTextContent("Failed command");
    expect(lessonRow("w1").querySelector(".ls-tag")).toHaveTextContent("Saved on purpose");
    expect(screen.queryByText(/stopped/i)).toBeNull();
  });

  it("uses the singular words for one failed command that came back once", async () => {
    openLessons([mistake("f1", { times: 1, sessions: 1 })]);
    await screen.findByText("lesson f1");
    expect(screen.getByText("1 failed command learned in this window. 1 has a failure record. 1 came back in a later session.")).toBeInTheDocument();
    expect(lessonRow("f1").querySelector(".ls-back")).toHaveTextContent("came back 1 time in 1 later session");
  });

  it("says that none came back when none did, and shows no summary without failed commands", async () => {
    const view = openLessons([mistake("f1", { times: 0, sessions: 0 }), mistake("f2", { times: 0, sessions: 0 })]);
    await screen.findByText("lesson f1");
    expect(screen.getByText("2 failed commands learned in this window. 2 have a failure record. None came back in a later session.")).toBeInTheDocument();

    view.unmount();
    openLessons([makeLesson("w1")]);
    await screen.findByText("lesson w1");
    expect(document.querySelector(".ls-sum")).toBeNull();
  });

  it("names an automatic row's source and links its text to the drawer route", async () => {
    openLessons(fixture(), { hash: "#/lessons?o=auto" });
    await screen.findByText("lesson a1");
    expect(lessonRow("a1").querySelector(".ls-meta")).toHaveTextContent("29 Nov · hippo · recalled 3 times · session summary");
    expect(lessonRow("a2").querySelector(".ls-meta")).toHaveTextContent("merge of related memories");
    expect(lessonRow("a1").querySelector(".ls-tag")).toHaveTextContent("Found automatically");
    expect(link("a1")).toHaveAttribute("href", "#/p/p%3Ahippo/m/a1");
  });
});

describe("Lessons: window and chips", () => {
  it("a tap on Found automatically shows the automatic rows and writes the kinds into the hash", async () => {
    const { calls } = openLessons(fixture());
    await screen.findByText("lesson w1");

    fireEvent.click(chip(/^Found automatically/));
    expect(await screen.findByText("lesson a1")).toBeInTheDocument();
    expect(hashNow()).toBe("#/lessons?o=rule,mistake,written,teammate,auto");
    expect(chip(/^Found automatically/)).toHaveAttribute("aria-pressed", "true");
    expect(calls.at(-1)).toContain("origins=rule%2Cmistake%2Cwritten%2Cteammate%2Cauto");
    expect(document.querySelectorAll("li.ls-row")).toHaveLength(8);
  });

  it("the last pressed chip cannot turn off and carries a hint", async () => {
    openLessons(fixture(), { hash: "#/lessons?o=mistake" });
    await screen.findByText("lesson f1");

    const last = chip(/^Failed commands/);
    expect(last).toHaveAttribute("aria-pressed", "true");
    expect(last).toHaveAttribute("aria-disabled", "true");
    expect(last).toHaveAccessibleDescription("At least one kind stays on");
    expect(chip(/^Saved on purpose/)).not.toHaveAttribute("aria-disabled");

    fireEvent.click(last);
    expect(hashNow()).toBe("#/lessons?o=mistake");
    expect(last).toHaveAttribute("aria-pressed", "true");
  });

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

  it("the window select is labelled Window, reads again for 30 days and writes days into the hash", async () => {
    const { calls } = openLessons(fixture());
    await screen.findByText("lesson w1");

    const select = screen.getByRole("combobox", { name: "Window" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Last 7 days", "Last 30 days"]);
    fireEvent.change(select, { target: { value: "30" } });
    await waitFor(() => expect(calls.at(-1)).toContain("days=30"));
    expect(hashNow()).toBe("#/lessons?days=30");
    expect(select).toHaveValue("30");
  });

  it("a new window or kind set starts again at 50 rows", async () => {
    const { calls } = openLessons(manyRows(120));
    await screen.findByText("lesson m1");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("lesson m51");
    expect(calls.at(-1)).toContain("limit=100");

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), { target: { value: "30" } });
    await waitFor(() => expect(calls.at(-1)).toContain("days=30"));
    expect(calls.at(-1)).toContain("limit=50");
  });
});

describe("Lessons: Pin and Forget", () => {
  it("Pin becomes Unpin, and between the settle and the reloaded page Unpin stays pressed", async () => {
    const view = openLessons([makeLesson("m1"), makeLesson("m2")]);
    await screen.findByText("lesson m2");
    const row = lessonRow("m2");
    expect(within(row).getByRole("button", { name: "Pin" })).toHaveAttribute("aria-pressed", "false");
    const reload = view.hold();

    fireEvent.click(within(row).getByRole("button", { name: "Pin" }));
    expect(within(row).getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");
    expect(toast()).toHaveTextContent("Pinned memory. Undo: Ctrl+Z");
    await waitFor(() => expect(view.reads()).toBe(2));
    expect(within(row).getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");

    reload.open();
    await waitFor(() => expect(screen.queryByText("Loading lessons…")).toBeNull());
    expect(within(lessonRow("m2")).getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");
    expect(within(lessonRow("m1")).getByRole("button", { name: "Pin" })).toHaveAttribute("aria-pressed", "false");
  });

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

  it("Forget strikes the row, disables Pin and keeps focus on the Forgetting button", async () => {
    openLessons(manyRows(3));
    await screen.findByText("lesson m2");
    const row = lessonRow("m2");
    const forget = within(row).getByRole("button", { name: "Forget" });
    forget.focus();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(forget);
    expect(row).toHaveClass("forgetting");
    expect(row).toHaveTextContent("forgetting");
    const struck = within(row).getByRole("button", { name: "Forgetting" });
    expect(struck).toHaveFocus();
    expect(struck).toHaveAttribute("aria-disabled", "true");
    expect(within(row).getByRole("button", { name: "Pin" })).toHaveAttribute("aria-disabled", "true");
    expect(toast()).toHaveTextContent("Forgetting memory. Undo: Ctrl+Z");

    fireEvent.click(within(row).getByRole("button", { name: "Pin" }));
    fireEvent.click(struck);
    expect(toast()).toHaveTextContent("Forgetting memory. Undo: Ctrl+Z");
    vi.useRealTimers();
    expect(within(row).queryByRole("button", { name: "Unpin" })).toBeNull();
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

  it("forgetting the last row moves focus to the previous row's link, and forgetting the only row to the heading", async () => {
    const view = openLessons(manyRows(2));
    await screen.findByText("lesson m2");
    for (const [id, next] of [["m2", "m1"], ["m1", null]] as const) {
      within(lessonRow(id)).getByRole("button", { name: "Forget" }).focus();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(within(lessonRow(id)).getByRole("button", { name: "Forget" }));
      act(() => {
        vi.advanceTimersByTime(6100);
      });
      vi.useRealTimers();
      await waitFor(() => expect(screen.queryByText(`lesson ${id}`)).toBeNull());
      if (next !== null) await waitFor(() => expect(link(next)).toHaveFocus());
    }
    expect(await screen.findByText("No lessons in the last 7 days.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Lessons" })).toHaveFocus());
    expect(view.serverRows()).toEqual([]);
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

  it("hides Show more when every row shows and at 500, where it says how to see the rest", async () => {
    const view = openLessons(manyRows(3));
    await screen.findByText("lesson m3");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    view.unmount();

    openLessons(manyRows(612), { extra: { "/api/lessons": () => json(makeLessonsPage(manyRows(612), { limit: 500 })) } });
    await screen.findByText("lesson m500");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(screen.getByText("Showing the first 500 of 612. Pick fewer kinds or a shorter window to see the rest.")).toBeInTheDocument();
  });
});

describe("Lessons: states", () => {
  it("shows the loading status with the toolbar and chips while the first read is in flight", async () => {
    const view = openLessons(fixture(), { holdFirst: true });
    expect(await screen.findByRole("status")).toHaveTextContent("Loading lessons…");
    expect(screen.getByRole("combobox", { name: "Window" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Lesson kinds" })).toBeInTheDocument();
    expect(document.querySelector("ul.ls-list")).toBeNull();

    view.release();
    expect(await screen.findByText("lesson w1")).toBeInTheDocument();
    expect(screen.queryByText("Loading lessons…")).toBeNull();
  });

  it("shows the server message with Retry when the first read fails, and Retry reads again", async () => {
    let reads = 0;
    const flaky: Handler = () => (reads++ === 0 ? json({ error: "db locked" }, 500) : json(makeLessonsPage(fixture())));
    openLessons(fixture(), { extra: { "/api/lessons": flaky } });

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load lessons: db locked");
    expect(document.querySelector("ul.ls-list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("lesson w1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the old rows when a new window fails to load", async () => {
    const byDays: Handler = (url) => (url.searchParams.get("days") === "30" ? json({ error: "boom" }, 500) : json(makeLessonsPage(fixture())));
    openLessons(fixture(), { extra: { "/api/lessons": byDays } });
    await screen.findByText("lesson w1");

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), { target: { value: "30" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load lessons: boom");
    expect(screen.getByText("lesson w1")).toBeInTheDocument();
    expect(screen.queryByText("Loading lessons…")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("an empty 7-day window offers the last 30 days, and an empty 30-day window does not", async () => {
    openLessons([]);
    expect(await screen.findByText("No lessons in the last 7 days.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the last 30 days" }));
    expect(await screen.findByText("No lessons in the last 30 days.")).toBeInTheDocument();
    expect(hashNow()).toBe("#/lessons?days=30");
    expect(screen.queryByRole("button", { name: "Show the last 30 days" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("an empty store says so when Lessons opens directly, before any overview read", async () => {
    const view = openLessons([], { overviewTotal: 0 });
    expect(await screen.findByText("No memories yet. Lessons show up here as your agents work.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show the last 30 days" })).toBeNull();
    expect(view.calls.some((c) => c.startsWith("/api/overview"))).toBe(false);
  });

  it("lessons hidden by the chips are not an empty store", async () => {
    openLessons([makeLesson("a1", { origin: "auto" })]);
    expect(await screen.findByText("No lessons of these kinds in the last 7 days.")).toBeInTheDocument();
    expect(screen.queryByText(/^No memories yet/)).toBeNull();
  });

  it("kinds that match nothing say so and offer no wider window", async () => {
    openLessons([makeLesson("a1", { origin: "auto" }), makeLesson("a2", { origin: "auto" })]);
    expect(await screen.findByText("No lessons of these kinds in the last 7 days.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show the last 30 days" })).toBeNull();
    expect(screen.getByRole("button", { name: "Found automatically 2" })).toHaveAttribute("aria-pressed", "false");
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

  it("a failed Refresh says so and keeps the rows", async () => {
    const fresh: Handler = (url) => (url.searchParams.has("fresh") ? json({ error: "boom" }, 500) : json(makeLessonsPage(fixture())));
    openLessons(fixture(), { extra: { "/api/lessons": fresh } });
    await screen.findByText("lesson w1");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refresh failed: boom");
    expect(screen.getByText("lesson w1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("a Refresh that fails after the window changed shows no alert over the new window", async () => {
    const failing = newGate();
    const fresh: Handler = (url) =>
      url.searchParams.has("fresh") ? failing.gate.then(() => json({ error: "boom" }, 500)) : json(makeLessonsPage(fixture()));
    openLessons(fixture(), { extra: { "/api/lessons": fresh } });
    await screen.findByText("lesson w1");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("button", { name: "Refreshing…" });
    fireEvent.change(screen.getByLabelText("Window"), { target: { value: "30" } });
    await waitFor(() => expect(hashNow()).toBe("#/lessons?days=30"));
    failing.open();
    await screen.findByRole("button", { name: "Refresh" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads again when the tab turns visible and the data is over 30 s old", async () => {
    const view = openLessons(fixture());
    await screen.findByText("lesson w1");
    const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(view.reads()).toBe(2));
    spy.mockRestore();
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

  it("leaves focus on the view switch when a lesson was opened and Lessons comes back through the switch", async () => {
    openLessons(manyRows(3), { extra: drawerRoutes });
    await screen.findByText("lesson m3");
    fireEvent.click(link("m3"));
    await waitFor(() => expect(hashNow()).toBe("#/p/p%3Ahippo/m/m3"));
    await screen.findByRole("radio", { name: "Lessons" });

    const radio = screen.getByRole("radio", { name: "Lessons" });
    radio.focus();
    fireEvent.click(radio);
    await screen.findByText("lesson m3");
    expect(radio).toHaveFocus();
  });

  it("remembers a plain click on a row link, but not a click with a modifier key", async () => {
    openLessons(manyRows(2));
    await screen.findByText("lesson m2");
    const stay = (e: Event) => e.preventDefault();
    document.addEventListener("click", stay, true);
    try {
      fireEvent.click(link("m1"), { ctrlKey: true });
      expect(window.history.state).toBeNull();
      fireEvent.click(link("m1"));
      expect(window.history.state).toEqual({ lessonOpened: "m1" });
    } finally {
      document.removeEventListener("click", stay, true);
    }
  });

  it("leaves focus alone when Lessons opens from the view switch", async () => {
    openLessons(manyRows(2), { hash: "#/" });
    await screen.findByText(/^Updated /);
    const radio = screen.getByRole("radio", { name: "Lessons" });
    radio.focus();
    fireEvent.click(radio);
    await screen.findByText("lesson m1");
    expect(radio).toHaveFocus();
  });
});
