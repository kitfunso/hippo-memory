import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, within, waitFor, act } from "@testing-library/react";
import { Board } from "./Board.js";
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

  it("N7: a gpu ask shows its yes-line to copy and takes no tap; a text ask points to its window", async () => {
    renderLane([
      makeAsk({ kind: "gpu", question: "Start the 300M rank job?", sessionName: "suiren", options: [], pick: null, yesLine: "yes isb-z3r-300m 473a64e9c8d5" }),
      makeAsk({ id: 2, kind: "text", question: "What should the report call it?", sessionName: "hippo-evals", options: [], pick: null }),
    ]);
    const lane = await laneOf();
    expect(within(lane).getByText("yes isb-z3r-300m 473a64e9c8d5")).toBeInTheDocument();
    expect(within(lane).getByRole("button", { name: "Copy the yes-line" })).toBeInTheDocument();
    expect(within(lane).getByText("Type this line in the suiren window.")).toBeInTheDocument();
    expect(within(lane).getByText("Reply in the hippo-evals window.")).toBeInTheDocument();
    expect(within(lane).getAllByRole("button")).toHaveLength(1);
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
