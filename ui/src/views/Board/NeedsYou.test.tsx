import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, within, waitFor, act } from "@testing-library/react";
import { Board } from "./Board.js";
import { drafts } from "./MessageBox.js";
import { fetchRouter, json, stubMedia, type Handler } from "../../testing/fixtures.js";
import { PHONE_QUERY } from "../../hooks/useMediaQuery.js";
import type { Ask } from "../../types.js";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function makeAsk(over: Partial<Ask> = {}): Ask {
  return {
    id: 1,
    kind: "choice",
    question: "Stop the hunt here and keep Q5?",
    context: "The last three routes found nothing.",
    options: ["Stop", "One more route"],
    pick: "Stop",
    yesLine: null,
    sessionName: "alphanova",
    status: "open",
    answer: null,
    createdAt: ago(7),
    waiterAt: new Date().toISOString(),
    ...over,
  };
}

/** The board over a stubbed server: `lane.asks` is what the next read of the lane returns. */
function renderLane(asks: Ask[], answer: Handler = () => json(makeAsk({ status: "answered", answer: "Stop" }))) {
  const lane = { asks };
  const { stub, calls } = fetchRouter({
    "/api/cards": () => json({ cards: [] }),
    "/api/asks": () => json({ asks: lane.asks }),
    ...Object.fromEntries(asks.map((a) => [`/api/asks/${a.id}/answer`, answer])),
  });
  vi.stubGlobal("fetch", stub);
  render(<Board />);
  return { lane, calls, reads: () => calls.filter((c) => c === "/api/asks").length };
}

const laneOf = () => screen.findByRole("region", { name: /^Needs you/ });
const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body));

describe("Needs you lane", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("N1: shows nothing while no ask is open, though the board has read the lane", async () => {
    const { reads } = renderLane([]);
    await screen.findByText("No cards yet");
    await waitFor(() => expect(reads()).toBe(1));
    expect(screen.queryByRole("region", { name: /^Needs you/ })).not.toBeInTheDocument();
  });

  it("N2: an ask shows its agent, question, two options with the agent's pick marked, and the time waited; a fourth ask hides behind +1 more", async () => {
    renderLane([makeAsk(), makeAsk({ id: 2 }), makeAsk({ id: 3 }), makeAsk({ id: 4 })]);
    const lane = await laneOf();
    expect(within(lane).getByRole("heading", { name: /Needs you/ })).toHaveTextContent("4");
    const first = within(lane).getAllByRole("article")[0];
    expect(within(first).getByText("alphanova")).toBeInTheDocument();
    expect(within(first).getByText("Stop the hunt here and keep Q5?")).toBeInTheDocument();
    expect(within(first).getByText("waiting 7 min")).toBeInTheDocument();
    const [stop, route] = within(first).getAllByRole("button");
    expect(stop).toHaveTextContent("Stop");
    expect(stop).toHaveTextContent("Agent's pick");
    expect(route).toHaveTextContent("One more route");
    expect(route).not.toHaveTextContent("Agent's pick");
    expect(within(lane).getAllByRole("article")).toHaveLength(3);
    fireEvent.click(within(lane).getByRole("button", { name: "+1 more" }));
    expect(within(lane).getAllByRole("article")).toHaveLength(4);
    expect(within(lane).getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
  });

  it("N3: one tap posts exactly the tapped option, marks it at once, and a second tap sends nothing", async () => {
    let finish: (r: Response) => void = () => {};
    const posts: unknown[] = [];
    const { reads } = renderLane([makeAsk()], (_url, init) => {
      posts.push(bodyOf(init));
      return new Promise<Response>((resolve) => (finish = resolve));
    });
    const lane = await laneOf();
    const route = within(lane).getByRole("button", { name: /One more route/ });
    fireEvent.click(route);
    expect(route).toHaveTextContent("Sending…");
    expect(within(lane).getByRole("status")).toHaveTextContent('Sending "One more route" to alphanova');
    fireEvent.click(within(lane).getByRole("button", { name: /Stop/ }));
    fireEvent.click(route);
    await act(async () => finish(json(makeAsk({ status: "answered", answer: "One more route" }))));
    await waitFor(() => expect(route).toHaveTextContent("Sent"));
    expect(posts).toEqual([{ option: "One more route" }]);
    expect(within(lane).getByRole("status")).toHaveTextContent("Answer saved. alphanova reads it in a few seconds.");
    expect(within(lane).getByRole("button", { name: /Stop/ })).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(reads()).toBe(2));
  });

  it("N4: a failed answer shows a plain message and Retry beside the options, and the raw error only in the console, keeps the tapped option, and Retry sends the same one", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const posts: unknown[] = [];
    renderLane([makeAsk()], (_url, init) => {
      posts.push(bodyOf(init));
      return posts.length === 1 ? json({ error: "No network" }, 500) : json(makeAsk({ status: "answered", answer: "One more route" }));
    });
    const lane = await laneOf();
    const route = within(lane).getByRole("button", { name: /One more route/ });
    fireEvent.click(route);
    const alert = await within(lane).findByRole("alert");
    expect(alert).toHaveTextContent("Could not send. Check the connection, then tap Retry.");
    expect(alert).not.toHaveTextContent("No network");
    expect(log).toHaveBeenCalledWith("Could not send the answer to ask", 1, expect.objectContaining({ message: "No network" }));
    expect(route).toHaveTextContent("Not sent");
    expect(route).not.toHaveAttribute("aria-disabled");
    fireEvent.click(within(lane).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(route).toHaveTextContent("Sent"));
    expect(posts).toEqual([{ option: "One more route" }, { option: "One more route" }]);
    expect(within(lane).queryByRole("alert")).not.toBeInTheDocument();
    expect(route).toHaveFocus();
  });

  it("N5: an answered ask stays as saved until the next read drops it, then focus moves to the next ask", async () => {
    const { lane, reads } = renderLane([makeAsk(), makeAsk({ id: 2, question: "Publish hippo 3.24.2?", sessionName: "hippo-enterprise", options: ["Publish", "Hold"], pick: "Publish" })]);
    const region = await laneOf();
    const stop = within(region).getByRole("button", { name: /Stop/ });
    stop.focus();
    lane.asks = [makeAsk({ status: "answered", answer: "Stop" }), lane.asks[1]];
    fireEvent.click(stop);
    await waitFor(() => expect(stop).toHaveTextContent("Sent"));
    expect(within(region).getByRole("heading", { name: /Needs you/ })).toHaveTextContent("1");
    // The agent's waiter read the answer: the lane's next read no longer lists the ask.
    lane.asks = [lane.asks[1]];
    const before = reads();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText("Stop the hunt here and keep Q5?")).not.toBeInTheDocument());
    expect(screen.getByText("Publish hippo 3.24.2?")).toBeInTheDocument();
    expect(within(await laneOf()).getByRole("button", { name: /Publish/ })).toHaveFocus();
  });

  it("N6: an ask that another phone answered first shows the stored answer instead of a second send", async () => {
    const { lane } = renderLane([makeAsk()], () => json({ error: "This ask is already answered or closed" }, 409));
    const region = await laneOf();
    lane.asks = [makeAsk({ status: "answered", answer: "Stop" })];
    fireEvent.click(within(region).getByRole("button", { name: /One more route/ }));
    await waitFor(() => expect(within(region).getByRole("button", { name: /Stop/ })).toHaveTextContent("Stop"));
    await waitFor(() => expect(within(region).getByRole("status")).toHaveTextContent("Answer saved"));
    expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("N7: a gpu ask shows its yes-line to copy and takes no tap and no box; a text ask shows its box at once", async () => {
    renderLane([
      makeAsk({ kind: "gpu", question: "Start the 300M rank job?", sessionName: "suiren", options: [], pick: null, yesLine: "yes isb-z3r-300m 473a64e9c8d5" }),
      makeAsk({ id: 2, kind: "text", question: "What should the report call it?", sessionName: "hippo-evals", options: [], pick: null }),
    ]);
    const lane = await laneOf();
    expect(within(lane).getByText("yes isb-z3r-300m 473a64e9c8d5")).toBeInTheDocument();
    expect(within(lane).getByRole("button", { name: "Copy the yes-line" })).toBeInTheDocument();
    expect(within(lane).getByText("Type this line in the suiren window.")).toBeInTheDocument();
    const [gpu, text] = within(lane).getAllByRole("article");
    expect(within(gpu).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(gpu).getAllByRole("button")).toHaveLength(1);
    expect(within(text).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", "Write your reply");
    expect(within(text).getByRole("textbox", { name: "Message" })).not.toHaveFocus();
  });

  it("N8: on a phone the lane is the first block of the list and lists every ask", async () => {
    stubMedia(PHONE_QUERY);
    const card = { id: "card_1", title: "Do the thing", status: "ready", assigneeRuntime: null, repo: null, contract: null, budget: null, leaseUntil: null, heartbeatAt: null, createdAt: ago(60), updatedAt: ago(60), tenantId: "default", scope: null };
    const asks = [makeAsk(), makeAsk({ id: 2 }), makeAsk({ id: 3 }), makeAsk({ id: 4 })];
    const { stub } = fetchRouter({ "/api/cards": () => json({ cards: [card] }), "/api/asks": () => json({ asks }) });
    vi.stubGlobal("fetch", stub);
    const { container } = render(<Board />);
    const lane = await laneOf();
    expect(container.querySelector(".bd-cols")?.firstElementChild).toBe(lane);
    expect(within(lane).getAllByRole("article")).toHaveLength(4);
    expect(within(lane).queryByRole("button", { name: /^\+\d+ more$/ })).not.toBeInTheDocument();
  });

  // Unsent text is kept by ask id for the page session, so each typing test takes its own id.
  const elseButton = (lane: HTMLElement) => within(lane).getByRole("button", { name: "Tell it something else" });
  const boxOf = (lane: HTMLElement) => within(lane).getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  const type = (lane: HTMLElement, value: string) => fireEvent.change(boxOf(lane), { target: { value } });
  const send = (lane: HTMLElement) => fireEvent.click(within(lane).getByRole("button", { name: "Send" }));

  it("N10: the third button opens a box with the focus, closing it keeps the draft, and typed words post as text and show as saved", async () => {
    const posts: unknown[] = [];
    renderLane([makeAsk({ id: 10 })], (_url, init) => {
      posts.push(bodyOf(init));
      return json(makeAsk({ id: 10, status: "answered", answer: "Stop" }));
    });
    const lane = await laneOf();
    const other = elseButton(lane);
    expect(other).toHaveAttribute("aria-expanded", "false");
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(other);
    expect(other).toHaveAttribute("aria-expanded", "true");
    expect(boxOf(lane)).toHaveFocus();
    expect(boxOf(lane)).toHaveAttribute("placeholder", "Write what alphanova must do");
    type(lane, "x".repeat(1001));
    expect(within(lane).getByRole("alert")).toHaveTextContent("1 character too long. The limit is 1000.");
    expect(within(lane).getByRole("button", { name: "Send" })).toBeDisabled();
    type(lane, "  ");
    expect(within(lane).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(boxOf(lane), { key: "Enter" });
    type(lane, "Stop");
    fireEvent.click(other);
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(other);
    expect(boxOf(lane)).toHaveValue("Stop");
    expect(posts).toEqual([]);
    // Words that equal an option label still go as words.
    send(lane);
    await waitFor(() => expect(within(lane).getByRole("status")).toHaveTextContent("Answer saved. alphanova reads it in a few seconds."));
    expect(posts).toEqual([{ text: "Stop" }]);
  });

  it("N11: typed words that fail stay in the box, only a box with words can send again, and a sent answer locks every button and clears the draft", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const posts: unknown[] = [];
    let finish: (r: Response) => void = () => {};
    renderLane([makeAsk({ id: 11, waiterAt: ago(5) })], (_url, init) => {
      posts.push(bodyOf(init));
      return posts.length === 1 ? json({ error: "No network" }, 500) : new Promise<Response>((resolve) => (finish = resolve));
    });
    const lane = await laneOf();
    const other = elseButton(lane);
    fireEvent.click(other);
    type(lane, "Try Q6 first");
    send(lane);
    expect(await within(lane).findByRole("alert")).toHaveTextContent("Could not send. Check the connection, then tap Send.");
    expect(within(lane).getAllByRole("alert")).toHaveLength(1);
    expect(boxOf(lane)).toHaveValue("Try Q6 first");
    expect(boxOf(lane)).not.toHaveFocus();
    expect(within(lane).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    type(lane, "");
    send(lane);
    expect(posts).toHaveLength(1);
    type(lane, "Try Q6 first");
    send(lane);
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
    expect(other).toHaveFocus();
    expect(other).toHaveAttribute("aria-expanded", "false");
    expect(within(lane).getByRole("status")).toHaveTextContent('Sending "Try Q6 first" to alphanova');
    for (const button of within(lane).getAllByRole("button")) {
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).not.toBeDisabled();
      fireEvent.click(button);
    }
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
    await act(async () => finish(json(makeAsk({ id: 11, status: "answered", answer: "Try Q6 first" }))));
    await waitFor(() => expect(within(lane).getByRole("status")).toHaveTextContent("Answered: Try Q6 first Answer saved. alphanova gets it when it next checks for answers."));
    expect(posts).toEqual([{ text: "Try Q6 first" }, { text: "Try Q6 first" }]);
    expect(drafts.has("ask:11")).toBe(false);
  });

  const QUIET = "Not listening right now.";
  const KEPT = `${QUIET} Your answer is saved for it.`;
  const LATER = "Answer saved. alphanova gets it when it next checks for answers.";
  const SOON = "Answer saved. alphanova reads it in a few seconds.";
  // Each row has its own ask id, because unsent text is kept by id for the page session.
  it.each([
    { id: 20, kind: "choice", ago: 5, tap: "none", title: QUIET, line: "A tap saves your answer.", status: "" },
    { id: 21, kind: "choice", ago: 5, tap: "hangs", title: QUIET, line: null, status: 'Sending "Stop" to alphanova…' },
    { id: 22, kind: "choice", ago: 5, tap: 200, title: KEPT, line: null, status: LATER },
    { id: 23, kind: "choice", ago: 5, tap: 500, title: QUIET, line: null, status: "" },
    { id: 24, kind: "choice", ago: 5, tap: 409, title: QUIET, line: null, status: "Already answered or closed. It leaves the lane on the next refresh." },
    { id: 25, kind: "text", ago: 5, tap: "none", title: QUIET, line: null, status: "" },
    { id: 26, kind: "text", ago: 5, tap: 200, title: KEPT, line: null, status: `Answered: Stop\n${LATER}` },
    { id: 27, kind: "gpu", ago: 5, tap: "none", title: QUIET, line: null, status: "" },
    { id: 28, kind: "choice", ago: 0, tap: "none", title: "Listening now", line: null, status: "" },
    { id: 29, kind: "choice", ago: 0, tap: 200, title: "Listening now", line: null, status: SOON },
  ] as const)("N15: a $kind ask, waiter seen $ago min ago, answer $tap, says only what the board knows", async (row) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const over: Partial<Ask> = { id: row.id, kind: row.kind, context: null, waiterAt: ago(row.ago) };
    if (row.kind !== "choice") Object.assign(over, { options: [], pick: null });
    if (row.kind === "gpu") over.yesLine = "yes rank-job 473a64";
    renderLane([makeAsk(over)], () => {
      if (row.tap === "hangs") return new Promise<Response>(() => {});
      return row.tap === 200 ? json(makeAsk({ ...over, status: "answered", answer: "Stop" })) : json({ error: "Refused" }, Number(row.tap));
    });
    const lane = await laneOf();
    const card = within(lane).getByRole("article");
    if (row.tap !== "none" && row.kind === "choice") fireEvent.click(within(card).getByRole("button", { name: /Stop/ }));
    if (row.tap !== "none" && row.kind === "text") {
      type(lane, "Stop");
      send(lane);
    }
    if (row.tap === 500) await within(card).findByRole("alert");
    // A message box has its own status line, so the note is picked by class.
    await waitFor(() => expect(card.querySelector(".nu-note")?.textContent).toBe(row.status));
    expect(lane.outerHTML).not.toMatch(/offline|next start/i);
    const chip = card.querySelector(".nu-who");
    expect(chip).toHaveAttribute("title", row.title);
    expect(chip?.querySelector(".sr-only")?.textContent).toBe(`. ${row.title}`);
    expect(chip?.querySelector(".nu-dot")?.classList.contains("no-waiter")).toBe(row.ago > 0);
    expect(card.querySelector(".nu-ctx")?.textContent ?? null).toBe(row.line);
  });

  it("N12: a lane reload while typing keeps the box, its words and the focus", async () => {
    const { lane: server, reads } = renderLane([makeAsk({ id: 12 })]);
    const lane = await laneOf();
    fireEvent.click(elseButton(lane));
    type(lane, "Half a sent");
    const box = boxOf(lane);
    server.asks = [makeAsk({ id: 12 }), makeAsk({ id: 13, question: "A newer ask" })];
    const before = reads();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("A newer ask");
    expect(reads()).toBeGreaterThan(before);
    expect(boxOf(lane)).toBe(box);
    expect(box).toHaveValue("Half a sent");
    expect(box).toHaveFocus();
  });

  it("N13: a text ask takes a typed reply, and the focus stays on the ask once the box has left", async () => {
    const posts: unknown[] = [];
    const ask = makeAsk({ id: 14, kind: "text", question: "What should the report call it?", sessionName: "hippo-evals", options: [], pick: null });
    renderLane([ask], (_url, init) => {
      posts.push(bodyOf(init));
      return json({ ...ask, status: "answered", answer: "Call it the rank report" });
    });
    const lane = await laneOf();
    type(lane, "Call it the rank report");
    fireEvent.keyDown(boxOf(lane), { key: "Enter" });
    await waitFor(() => expect(within(lane).getByRole("status")).toHaveTextContent("Answered: Call it the rank report Answer saved. hippo-evals reads it in a few seconds."));
    expect(posts).toEqual([{ text: "Call it the rank report" }]);
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(lane).getByRole("article")).toHaveFocus();
  });

  it("N14: typed words for an ask that is gone say so, with no Retry and no box", async () => {
    renderLane([makeAsk({ id: 15 })], () => json({ error: "Not found" }, 404));
    const lane = await laneOf();
    fireEvent.click(elseButton(lane));
    type(lane, "Too late");
    send(lane);
    await waitFor(() => expect(within(lane).getByRole("status")).toHaveTextContent("Already answered or closed."));
    expect(within(lane).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(lane).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("N9: the lane reads again every 15 s while the tab is visible, and not while it is hidden", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { reads } = renderLane([makeAsk()]);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(reads()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads()).toBe(2);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads()).toBe(2);
  });
});
