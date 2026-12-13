import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import { Board } from "./Board.js";
import type { Card, CardDetail } from "../../types.js";

interface QueuedResponse {
  status: number;
  body: unknown;
}

function createRouter() {
  const queues = new Map<string, Array<QueuedResponse | Promise<Response>>>();
  const calls = new Map<string, number>();

  function queue(path: string, entry: QueuedResponse | Promise<Response>) {
    const existing = queues.get(path);
    if (existing) existing.push(entry);
    else queues.set(path, [entry]);
  }

  async function fetchStub(path: string): Promise<Response> {
    calls.set(path, (calls.get(path) ?? 0) + 1);
    const next = queues.get(path)?.shift();
    if (next === undefined) throw new Error(`no queued response for ${path}`);
    return next instanceof Promise ? next : new Response(JSON.stringify(next.body), { status: next.status });
  }

  return { queue, fetchStub, callCount: (path: string) => calls.get(path) ?? 0 };
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    id: "card_1",
    title: "Do the thing",
    status: "backlog",
    assigneeRuntime: null,
    repo: null,
    contract: null,
    budget: null,
    leaseUntil: null,
    heartbeatAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    tenantId: "default",
    scope: null,
    ...overrides,
  };
}

function makeDetail(card: Card, overrides: Partial<CardDetail> = {}): CardDetail {
  return {
    card,
    deps: { parents: [], children: [] },
    runs: [],
    comments: [],
    handoff: null,
    ...overrides,
  };
}

function renderBoard(router: ReturnType<typeof createRouter>) {
  vi.stubGlobal("fetch", router.fetchStub);
  return render(<Board />);
}

describe("Board", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("B5: tile meta reflects the lease predicate", async () => {
    const router = createRouter();
    const future = new Date(Date.now() + 3600_000).toISOString();
    const past = new Date(Date.now() - 3600_000).toISOString();
    const cards = [
      makeCard({ id: "card_future", status: "running", assigneeRuntime: "r1", leaseUntil: future }),
      makeCard({ id: "card_past", status: "running", assigneeRuntime: "r2", leaseUntil: past }),
      makeCard({ id: "card_null", status: "running", assigneeRuntime: "r3", leaseUntil: null }),
      makeCard({ id: "card_ready", status: "ready", assigneeRuntime: "r4" }),
    ];
    router.queue("/api/cards", { status: 200, body: { cards } });
    renderBoard(router);
    await screen.findAllByRole("heading", { level: 3 });

    expect(screen.getByText(/lease until/)).toBeInTheDocument();
    expect(screen.getAllByText(/lease expired/).length).toBe(2);
    expect(screen.getByText("r4")).toBeInTheDocument();
    expect(screen.getAllByText(/lease/i).length).toBe(3);
  });

  it("B6: opens the dialog on click, focuses esc, and Escape or the esc button both return focus to the tile", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_x", title: "Ship the thing", status: "done" });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    const detail = makeDetail(card, {
      deps: { parents: ["card_p"], children: ["card_c"] },
      runs: [{ id: 1, card: card.id, runtime: "r1", sessionId: null, started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T01:00:00.000Z", outcome: "success" }],
      comments: [{ id: 1, cardId: card.id, author: "a", body: "note", createdAt: "2026-01-01T00:00:00.000Z" }],
      handoff: { sessionId: "s1", summary: "handed off", updatedAt: "2026-01-01T00:00:00.000Z" },
    });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: detail });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /ship the thing/i });
    fireEvent.click(tile);

    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    const escButton = within(dialog).getByRole("button", { name: "esc, close card details" });
    await waitFor(() => expect(escButton).toHaveFocus());

    expect(within(dialog).getByText("card_p")).toBeInTheDocument();
    expect(within(dialog).getByText("card_c")).toBeInTheDocument();
    expect(within(dialog).getByText(/run 1:/)).toBeInTheDocument();
    expect(within(dialog).getByText(/note/)).toBeInTheDocument();
    expect(within(dialog).getByText(/handed off/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(tile).toHaveFocus();

    router.queue(`/api/cards/${card.id}`, { status: 200, body: detail });
    fireEvent.click(tile);
    const dialog2 = await screen.findByRole("dialog", { name: "Card details" });
    const escButton2 = within(dialog2).getByRole("button", { name: "esc, close card details" });
    await waitFor(() => expect(escButton2).toHaveFocus());
    fireEvent.click(escButton2);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(tile).toHaveFocus();
  });

  it("B8: a failed refresh keeps the cards and shows role alert", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_1", title: "Keep me" });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    renderBoard(router);
    await screen.findByRole("button", { name: /keep me/i });

    router.queue("/api/cards", { status: 500, body: { error: "boom" } });
    fireEvent.click(screen.getByRole("button", { name: /^refresh$/i }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /keep me/i })).toBeInTheDocument();
  });
});
