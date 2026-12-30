/// <reference types="vite/client" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import { Board } from "./Board.js";
import { when } from "./when.js";
import { PHONE_QUERY, PRIMARY_COARSE_QUERY } from "../../hooks/useMediaQuery.js";
import type { CardComment, CardDetail, CardListItem } from "../../types.js";

// Vite reads the sheet CSS, so the ui project needs no Node types.
const boardCss = import.meta.glob<string>("./board.css", { query: "?raw", import: "default", eager: true })["./board.css"] ?? "";

interface QueuedResponse {
  status: number;
  body: unknown;
}

function createRouter() {
  const queues = new Map<string, Array<QueuedResponse | Promise<Response>>>();
  // No ask is open unless a test queues one; NeedsYou.test.tsx covers the lane.
  const defaults = new Map<string, QueuedResponse>([["/api/asks", { status: 200, body: { asks: [] } }]]);
  const calls = new Map<string, number>();

  function queue(path: string, entry: QueuedResponse | Promise<Response>) {
    const existing = queues.get(path);
    if (existing) existing.push(entry);
    else queues.set(path, [entry]);
  }

  // Answers every call that finds its queue empty, for a test that opens cards but does not care about the list.
  function always(path: string, entry: QueuedResponse) {
    defaults.set(path, entry);
  }

  async function fetchStub(path: string): Promise<Response> {
    calls.set(path, (calls.get(path) ?? 0) + 1);
    const next = queues.get(path)?.shift() ?? defaults.get(path);
    if (next === undefined) throw new Error(`no queued response for ${path}`);
    return next instanceof Promise ? next : new Response(JSON.stringify(next.body), { status: next.status });
  }

  return { queue, always, fetchStub, callCount: (path: string) => calls.get(path) ?? 0 };
}

function makeCard(overrides: Partial<CardListItem> = {}): CardListItem {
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
    commentCount: 0,
    lastCommentAt: null,
    ...overrides,
  };
}

function makeDetail(card: CardListItem, overrides: Partial<CardDetail> = {}): CardDetail {
  return {
    card,
    deps: { parents: [], children: [] },
    runs: [],
    comments: [],
    handoff: null,
    ...overrides,
  };
}

// Lets a request that nothing on screen shows finish.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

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
    await screen.findAllByRole("heading", { level: 2 });

    expect(screen.getByText(/Lease until/)).toBeInTheDocument();
    expect(screen.getAllByText("Lease expired").length).toBe(2);
    expect(screen.getByText("r4")).toBeInTheDocument();
    expect(screen.getAllByText(/lease/i).length).toBe(3);
  });

  it("reads the cards again as the clock moves, so a renewed lease never shows as expired", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const router = createRouter();
      const running = (mins: number) => makeCard({ status: "running", leaseUntil: new Date(Date.now() + mins * 60_000).toISOString() });
      router.queue("/api/cards", { status: 200, body: { cards: [running(1)] } });
      router.always("/api/cards", { status: 200, body: { cards: [running(240)] } });
      renderBoard(router);
      await screen.findByText(/Lease until/);
      act(() => vi.advanceTimersByTime(90_000));
      expect(screen.getByText("Lease expired")).toBeInTheDocument();
      expect(await screen.findByText(/Lease until/)).toBeInTheDocument();
      expect(router.callCount("/api/cards")).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("B6: opens the dialog on click, focuses Close, and Escape or the Close button both return focus to the tile", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_x", title: "Ship the thing", status: "done" });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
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
    const closeButton = within(dialog).getByRole("button", { name: "Close card" });
    await waitFor(() => expect(closeButton).toHaveFocus());

    expect(within(dialog).getByText("card_p")).toBeInTheDocument();
    expect(within(dialog).getByText("card_c")).toBeInTheDocument();
    expect(within(dialog).getByText("Run 1")).toBeInTheDocument();
    expect(within(dialog).getByText(/note/)).toBeInTheDocument();
    expect(within(dialog).getByText(/handed off/)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Ship the thing" })).toBe(dialog);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(tile).toHaveFocus();

    router.queue(`/api/cards/${card.id}`, { status: 200, body: detail });
    fireEvent.click(tile);
    const dialog2 = await screen.findByRole("dialog", { name: "Card details" });
    const closeButton2 = within(dialog2).getByRole("button", { name: "Close card" });
    await waitFor(() => expect(closeButton2).toHaveFocus());
    fireEvent.click(closeButton2);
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

  it("B9: Enter sends the message; a failure keeps the text for Retry, which sends it, shows it in place and reloads the list for the tile", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_m", title: "Talk to me" });
    const comment = { id: 7, cardId: card.id, author: "keith@github", body: "ship it", createdAt: "2026-01-02T00:00:00.000Z" };
    let answer: (r: Response) => void = () => {};
    // The list loads at start, when the card opens, and once after the send that succeeds; the failed send reloads nothing.
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    router.queue(`/api/cards/${card.id}/comments`, { status: 500, body: { error: "boom" } });
    router.queue(`/api/cards/${card.id}/comments`, new Promise<Response>((resolve) => (answer = resolve)));
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [comment] }) });
    router.queue("/api/cards", { status: 200, body: { cards: [{ ...card, commentCount: 1, lastCommentAt: comment.createdAt }] } });
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
      return router.fetchStub(path);
    });
    render(<Board />);

    const tile = await screen.findByRole("button", { name: /talk to me/i });
    fireEvent.click(tile);
    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    const box = await within(dialog).findByRole("textbox", { name: "Message" });
    expect(within(dialog).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.change(box, { target: { value: " ship it " } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(posted).toEqual([]);
    fireEvent.keyDown(box, { key: "Enter" });

    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Could not send: boom");
    expect(box).toHaveValue(" ship it ");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByRole("button", { name: "Sending…" })).toBeDisabled();
    answer(new Response(JSON.stringify(comment), { status: 201 }));

    const sent = await within(dialog).findByText("ship it", { selector: "p" });
    expect(sent.closest("li")).toHaveTextContent("keith@github");
    expect(posted).toEqual([{ body: "ship it" }, { body: "ship it" }]);
    expect(box).toHaveValue("");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(router.callCount(`/api/cards/${card.id}`)).toBe(2));
    await waitFor(() => expect(tile).toHaveTextContent("1 message"));
    expect(router.callCount("/api/cards")).toBe(3);
  });

  it("B17: opening a card, or retrying a detail that failed, reloads the list, and the tile shows what the list says, not what the thread holds", async () => {
    const router = createRouter();
    const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 22, min)).toISOString();
    const card = makeCard({ id: "card_g", title: "Grew since", commentCount: 1, lastCommentAt: at(10) });
    const late = makeCard({ id: "card_r", title: "Retry me" });
    const grown = { ...card, commentCount: 2, lastCommentAt: at(20) };
    const reply: CardComment = { id: 9, cardId: late.id, author: "codex", body: "done", createdAt: at(30) };
    router.queue("/api/cards", { status: 200, body: { cards: [card, late] } });
    router.queue("/api/cards", { status: 200, body: { cards: [grown, late] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    // Opening the second card reloads the list before its detail fails; an agent then comments, and only the retry's reload sees it.
    router.queue("/api/cards", { status: 200, body: { cards: [grown, late] } });
    router.queue(`/api/cards/${late.id}`, { status: 500, body: { error: "down" } });
    router.queue(`/api/cards/${late.id}`, { status: 200, body: makeDetail(late, { comments: [reply] }) });
    router.queue("/api/cards", { status: 200, body: { cards: [grown, { ...late, commentCount: 1, lastCommentAt: reply.createdAt }] } });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /grew since/i });
    expect(tile).toHaveTextContent("1 message");
    fireEvent.click(tile);
    await waitFor(() => expect(tile).toHaveTextContent("2 messages"));
    await screen.findByRole("textbox", { name: "Message" });
    expect(tile).toHaveTextContent("2 messages");
    expect(tile.querySelector("time")).toHaveAttribute("datetime", at(20));

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const lateTile = screen.getByRole("button", { name: /retry me/i });
    fireEvent.click(lateTile);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await within(await screen.findByRole("dialog")).findByText("done", { selector: "p" });
    await waitFor(() => expect(lateTile).toHaveTextContent("1 message"));
    expect(lateTile.querySelector("time")).toHaveAttribute("datetime", at(30));
    expect(router.callCount("/api/cards")).toBe(4);
  });

  it("B23: a click on the card that is already open reloads its thread and the tile together", async () => {
    const router = createRouter();
    const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 22, min)).toISOString();
    const card = makeCard({ id: "card_o", title: "Stay open", commentCount: 1, lastCommentAt: at(10) });
    const old: CardComment = { id: 1, cardId: card.id, author: "codex", body: "first", createdAt: at(10) };
    const fresh: CardComment = { id: 2, cardId: card.id, author: "codex", body: "second", createdAt: at(20) };
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [old] }) });
    router.queue("/api/cards", { status: 200, body: { cards: [{ ...card, commentCount: 2, lastCommentAt: at(20) }] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [fresh, old] }) });
    router.queue("/api/cards", { status: 200, body: { cards: [{ ...card, commentCount: 2, lastCommentAt: at(20) }] } });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /stay open/i });
    fireEvent.click(tile);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("first", { selector: "p" });
    fireEvent.click(tile);
    await within(dialog).findByText("second", { selector: "p" });
    await waitFor(() => expect(tile).toHaveTextContent("2 messages"));
  });

  it("B24: a thread newer than the list reads the list again, so the tile catches up", async () => {
    const router = createRouter();
    const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 22, min)).toISOString();
    const card = makeCard({ id: "card_n", title: "Detail ahead", commentCount: 0 });
    const reply: CardComment = { id: 5, cardId: card.id, author: "codex", body: "ahead", createdAt: at(40) };
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [reply] }) });
    router.queue("/api/cards", { status: 200, body: { cards: [{ ...card, commentCount: 1, lastCommentAt: reply.createdAt }] } });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /detail ahead/i });
    fireEvent.click(tile);
    await within(await screen.findByRole("dialog")).findByText("ahead", { selector: "p" });
    await waitFor(() => expect(tile).toHaveTextContent("1 message"));
  });

  it("B10: the thread shows oldest first, the newest message next to the composer, and the tile counts them", async () => {
    const router = createRouter();
    const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 22, min)).toISOString();
    const card = makeCard({ id: "card_t", title: "Thread me", commentCount: 3, lastCommentAt: at(30) });
    const msg = (id: number, author: string, body: string, min: number): CardComment => ({ id, cardId: card.id, author, body, createdAt: at(min) });
    // The server answers newest first.
    const comments = [msg(3, "codex", "third", 30), msg(2, "keith@github", "second", 20), msg(1, "codex", "first\nline two", 10)];
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments }) });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /thread me/i });
    expect(tile).toHaveTextContent("3 messages");
    fireEvent.click(tile);
    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    const thread = await within(dialog).findByRole("list");
    const bodies = within(thread).getAllByRole("listitem").map((li) => li.querySelector("p")?.textContent);
    expect(bodies).toEqual(["first\nline two", "second", "third"]);
    const form = within(dialog).getByRole("form", { name: "Message on this card" });
    expect(thread.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(thread.nextElementSibling).toBeNull();
  });

  it("B16: messages and author names with HTML in them, grouped or just sent, show as text, and no tag from them reaches the page", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_h", title: "Hostile", commentCount: 2, lastCommentAt: "2026-12-20T22:11:00.000Z" });
    const first = '<img src=x onerror="alert(1)"><b>bold</b>';
    const second = "<b>same author</b><script>alert(2)</script>";
    const mine = '<a href="javascript:alert(3)">x</a><i onclick="alert(4)">y</i>';
    const agent = '<img src=x onerror="alert(5)">';
    const me = '<b onclick="alert(6)">me</b>';
    // The second message joins the first: same author inside 5 minutes.
    const comments: CardComment[] = [
      { id: 2, cardId: card.id, author: agent, body: second, createdAt: "2026-12-20T22:11:00.000Z" },
      { id: 1, cardId: card.id, author: agent, body: first, createdAt: "2026-12-20T22:10:00.000Z" },
    ];
    const stored: CardComment = { id: 3, cardId: card.id, author: me, body: mine, createdAt: "2026-12-20T22:12:00.000Z" };
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments }) });
    router.queue(`/api/cards/${card.id}/comments`, { status: 201, body: stored });
    router.queue(`/api/cards/${card.id}`, new Promise<Response>(() => {}));
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /hostile/i }));
    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    await within(dialog).findByRole("list");
    const asText = (bodies: string[], authors: string[]) => {
      expect([...dialog.querySelectorAll("ol li p")].map((p) => p.textContent)).toEqual(bodies);
      expect([...dialog.querySelectorAll(".cd-msg-a")].map((a) => a.textContent)).toEqual(authors);
      expect(dialog.querySelector("img, b, i, a, script, [onerror], [onclick]")).toBeNull();
    };
    asText([first, second], [agent, agent]);

    fireEvent.change(within(dialog).getByRole("textbox", { name: "Message" }), { target: { value: mine } });
    fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "Message" }), { key: "Enter" });
    await within(dialog).findByText(mine, { selector: "p" });
    asText([first, second, mine], [agent, agent, me]);
  });

  it("B18: a send answered after its panel closed still updates the tile, without reopening", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_late", title: "Reply later" });
    const comment = { id: 1, cardId: card.id, author: "dashboard", body: "late hello", createdAt: "2026-12-20T22:10:00.000Z" };
    let answer: (r: Response) => void = () => {};
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    router.queue(`/api/cards/${card.id}/comments`, new Promise<Response>((resolve) => (answer = resolve)));
    router.queue("/api/cards", { status: 200, body: { cards: [{ ...card, commentCount: 1, lastCommentAt: comment.createdAt }] } });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /reply later/i });
    fireEvent.click(tile);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "late hello" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await screen.findByRole("button", { name: "Sending…" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(tile).not.toHaveTextContent("message");
    answer(new Response(JSON.stringify(comment), { status: 201 }));

    await waitFor(() => expect(tile).toHaveTextContent("1 message"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("B19: a sent comment that a reload already put in the thread shows once", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_dup", title: "Once only" });
    const comment = { id: 5, cardId: card.id, author: "dashboard", body: "only once", createdAt: "2026-12-20T22:10:00.000Z" };
    let answer: (r: Response) => void = () => {};
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    router.queue(`/api/cards/${card.id}/comments`, new Promise<Response>((resolve) => (answer = resolve)));
    // Refresh reads the stored comment before the POST answers; the reload after the send never lands.
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [comment] }) });
    router.queue(`/api/cards/${card.id}`, new Promise<Response>(() => {}));
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /once only/i }));
    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    const box = await within(dialog).findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "only once" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await within(dialog).findByRole("button", { name: "Sending…" });
    fireEvent.click(screen.getByRole("button", { name: /^refresh$/i }));
    await within(dialog).findByText("only once", { selector: "p" });
    answer(new Response(JSON.stringify(comment), { status: 201 }));

    await waitFor(() => expect(router.callCount(`/api/cards/${card.id}`)).toBe(3));
    expect(within(dialog).getAllByText("only once", { selector: "p" })).toHaveLength(1);
  });

  it("B12: Escape closes the panel but keeps an unsent draft, which is back when the card reopens", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_draft", title: "Draft me" });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /draft me/i });
    fireEvent.click(tile);
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "half a thought" } });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(tile);
    expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("half a thought");
  });

  it("B13: on a phone the card sheet takes its height from visualViewport, never from innerHeight", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_kb", title: "Type on me" });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    const noop = () => {};
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY, addEventListener: noop, removeEventListener: noop }));
    // A phone that wide content zoomed out reports an innerHeight taller than the screen; the keyboard leaves 225 px.
    vi.stubGlobal("innerHeight", 537);
    vi.stubGlobal("visualViewport", { height: 225, offsetTop: 12, scale: 1, addEventListener: noop, removeEventListener: noop });
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /type on me/i }));
    const sheet = await screen.findByRole("dialog", { name: "Card details" });
    expect(sheet).toHaveClass("sheet");
    expect([sheet.style.getPropertyValue("--vvh"), sheet.style.getPropertyValue("--vvt")]).toEqual(["225px", "12px"]);
  });

  it("B20: a finger as the main pointer gets the phone sheet and a new line on Enter, whatever the layout width", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_land", title: "Landscape" });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    const noop = () => {};
    // A touch screen matches both queries, as a landscape phone does at 844 px wide.
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY || query === PRIMARY_COARSE_QUERY, addEventListener: noop, removeEventListener: noop }));
    vi.stubGlobal("visualViewport", { height: window.innerHeight - 300, offsetTop: 0, scale: 1, addEventListener: noop, removeEventListener: noop });
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /landscape/i }));
    const dialog = await screen.findByRole("dialog", { name: "Card details" });
    expect(dialog).toHaveClass("sheet");
    expect(dialog.style.getPropertyValue("--vvh")).toBe(`${window.innerHeight - 300}px`);
    const box = await within(dialog).findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "one" } });
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(true);
    expect(router.callCount(`/api/cards/${card.id}/comments`)).toBe(0);
    expect(within(dialog).queryByText(/Enter sends/)).not.toBeInTheDocument();
  });

  it("B22: board.css writes its one phone block with the text of PHONE_QUERY, so a landscape phone gets the list and the sheet", () => {
    // jsdom cannot apply a media query, so the rule text is the check; scripts that drive a phone in a browser cover the effect.
    const queries = Array.from(boardCss.matchAll(/@media([^{]*)\{/g), (m) => m[1].trim());
    expect(queries).toEqual([PHONE_QUERY]);
  });

  it("hangs the card panel from the board with its header pinned, so open asks never hide the title and Close", () => {
    // jsdom lays nothing out, so the rule text is the check, as in B22.
    const rule = (selector: string) => boardCss.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".bd")).toContain("position: relative");
    expect(rule(".bd-body")).not.toContain("position");
    expect(rule(".cd-h")).toContain("position: sticky");
  });

  it("B21: a tap on the clamped title opens the whole title, and another closes it", async () => {
    const router = createRouter();
    const title = "Make the export job skip rows it already wrote ".repeat(6).trim();
    const card = makeCard({ id: "card_long", title });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /make the export job/i }));
    const dialog = await screen.findByRole("dialog");
    const button = await within(dialog).findByRole("button", { name: title });
    const heading = within(dialog).getByRole("heading", { level: 2 });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(heading).not.toHaveAttribute("data-open");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(heading).toHaveAttribute("data-open");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(heading).not.toHaveAttribute("data-open");
  });

  it("keeps a pasted text over the limit whole, says how far over it is, and does not send it", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_long", title: "Long paste" });
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    renderBoard(router);

    fireEvent.click(await screen.findByRole("button", { name: /long paste/i }));
    const box = await screen.findByRole("textbox", { name: "Message" });
    expect(box).not.toHaveAttribute("maxlength");
    fireEvent.change(box, { target: { value: "x".repeat(10_200) } });
    expect(screen.getByRole("alert")).toHaveTextContent("200 characters too long. The limit is 10000.");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.change(box, { target: { value: ` ${"x".repeat(10_000)} ` } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(router.callCount(`/api/cards/${card.id}/comments`)).toBe(0);
  });

  it("B14: Escape that cancels an IME composition keeps the panel; closing mid-send leaves no draft to resend, and a late failure keeps a newer draft", async () => {
    const router = createRouter();
    const card = makeCard({ id: "card_race", title: "Race me" });
    const comment = { id: 1, cardId: card.id, author: "dashboard", body: "sent once", createdAt: "2026-01-02T00:00:00.000Z" };
    let answer: (r: Response) => void = () => {};
    router.always("/api/cards", { status: 200, body: { cards: [card] } });
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card) });
    router.queue(`/api/cards/${card.id}/comments`, new Promise<Response>((resolve) => (answer = resolve)));
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [comment] }) });
    renderBoard(router);

    const tile = await screen.findByRole("button", { name: /race me/i });
    fireEvent.click(tile);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.keyDown(box, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.change(box, { target: { value: "sent once" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await screen.findByRole("button", { name: "Sending…" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    answer(new Response(JSON.stringify(comment), { status: 201 }));
    await settle();

    fireEvent.click(tile);
    const reopened = await screen.findByRole("textbox", { name: "Message" });
    expect(reopened).toHaveValue("");

    // A send that fails after the panel was closed and reopened must not overwrite the draft typed since.
    let fail: (r: Response) => void = () => {};
    router.queue(`/api/cards/${card.id}/comments`, new Promise<Response>((resolve) => (fail = resolve)));
    fireEvent.change(reopened, { target: { value: "late draft" } });
    fireEvent.keyDown(reopened, { key: "Enter" });
    await screen.findByRole("button", { name: "Sending…" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [comment] }) });
    fireEvent.click(tile);
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "newer draft" } });
    fail(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
    await settle();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    router.queue(`/api/cards/${card.id}`, { status: 200, body: makeDetail(card, { comments: [comment] }) });
    fireEvent.click(tile);
    expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("newer draft");
  });

  it("B15: on a phone the list groups by status, Blocked then Review then Running", async () => {
    const router = createRouter();
    const cards = [
      makeCard({ id: "card_a", title: "A", status: "running" }),
      makeCard({ id: "card_b", title: "B", status: "blocked" }),
      makeCard({ id: "card_c", title: "C", status: "review" }),
    ];
    router.queue("/api/cards", { status: 200, body: { cards } });
    const noop = () => {};
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY, addEventListener: noop, removeEventListener: noop }));
    renderBoard(router);

    const heads = await screen.findAllByRole("heading", { level: 2 });
    expect(heads.slice(0, 3).map((h) => h.querySelector("span")?.textContent)).toEqual(["Blocked", "Review", "Running"]);
  });

  it.each([
    ["30 s ago", 30_000, "just now"],
    ["in the future", -60_000, "just now"],
    ["5 min ago", 5 * 60_000, "5 min ago"],
    ["earlier today", 2 * 3600_000, "Today 21:00"],
    ["this year", 3 * 86_400_000, "17 Dec 23:00"],
    ["last year", 400 * 86_400_000, "15 Nov 2025 23:00"],
  ])("B11: when() reads %s as %s", (_label, ago, expected) => {
    const now = new Date(2026, 11, 20, 23, 0).getTime();
    expect(when(new Date(now - ago).toISOString(), now)).toBe(expected);
  });
});
