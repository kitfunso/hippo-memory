import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { App } from "../../App";
import { parseHash, routeHash } from "../../router";
import { fetchRouter, json, type Handler } from "../../testing/fixtures";
import type { ReviewItem } from "../../types";

const makeItem = (id: string, over: Partial<ReviewItem> = {}): ReviewItem => ({
  id,
  kind: "junk",
  reason: "sleep-audit: too short",
  originalScope: null,
  quarantinedAt: "2026-12-22T10:00:00Z",
  contentPreview: "preview only",
  content: `text of ${id}`,
  ...over,
});

const ok: Handler = () => json({ changed: true });

/** The app on `#/review` over a stubbed server; `server.items` is what the next read returns. */
function openReview(items: ReviewItem[], post: Handler = ok, verbs = ["approve", "reject", "edit", "merge"]) {
  const server = { items };
  const bodies: [string, object][] = [];
  const write: Handler = async (url, init) => {
    bodies.push([url.pathname, JSON.parse(String(init?.body))]);
    const res = await post(url, init);
    if (res.ok) server.items = server.items.filter((i) => !url.pathname.startsWith(`/api/review/${i.id}/`));
    return res;
  };
  const router = fetchRouter({
    "/api/review": () => json({ items: server.items }),
    ...Object.fromEntries(items.flatMap((i) => verbs.map((v) => [`/api/review/${i.id}/${v}`, write]))),
  });
  vi.stubGlobal("fetch", router.stub);
  window.history.replaceState(null, "", "#/review");
  render(<App />);
  return { server, bodies, reads: () => router.calls.filter((c) => c === "/api/review").length };
}

const row = async (id: string): Promise<HTMLElement> => {
  await screen.findByRole("heading", { name: "Review queue" });
  return waitFor(() => {
    const li = document.querySelector<HTMLElement>(`li[data-review-id="${id}"]`);
    if (li === null) throw new Error(`no row ${id}`);
    return li;
  });
};
const button = (li: HTMLElement, name: string) => within(li).getByRole("button", { name });
const type = (li: HTMLElement, name: string, value: string) => fireEvent.change(within(li).getByRole("textbox", { name }), { target: { value } });
const gone = (id: string) => waitFor(() => expect(document.querySelector(`li[data-review-id="${id}"]`)).toBeNull());

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "#/");
});

describe("review view", () => {
  it.each([
    ["approve", "Approve", {}, "Approved m1."],
    ["reject", "Reject", {}, "Rejected m1."],
  ])("%s sends one POST at once and the item leaves", async (verb, label, body, said) => {
    const { bodies, reads } = openReview([makeItem("m1"), makeItem("m2")]);
    const li = await row("m1");
    button(li, label).focus();
    fireEvent.click(button(li, label));
    await gone("m1");
    expect(bodies).toEqual([[`/api/review/m1/${verb}`, body]]);
    expect(screen.getByRole("status").textContent).toBe(said);
    expect(document.activeElement).toBe(await row("m2"));
    await waitFor(() => expect(reads()).toBe(2));
  });

  it("edit starts with the full content, sends it, and the last row hands the focus to the heading", async () => {
    const { bodies } = openReview([makeItem("m1")]);
    const li = await row("m1");
    fireEvent.click(button(li, "Edit"));
    expect(within(li).getByRole<HTMLTextAreaElement>("textbox", { name: "Text" }).value).toBe("text of m1");
    type(li, "Text", "  ");
    expect(button(li, "Send").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button(li, "Send"));
    expect(bodies).toEqual([]);
    type(li, "Text", "better");
    button(li, "Send").focus();
    fireEvent.click(button(li, "Send"));
    await gone("m1");
    expect(bodies).toEqual([["/api/review/m1/edit", { content: "better" }]]);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Review queue" }));
    expect(await screen.findByText("Nothing waits for review.")).toBeTruthy();
  });

  it("shows what the server says about the text of a rejected item", async () => {
    openReview([makeItem("m1")], () => json({ refusedText: ["hippo refuses this text from now on."], warnings: ["a copy stays"] }));
    fireEvent.click(button(await row("m1"), "Reject"));
    await gone("m1");
    expect(screen.getByRole("status").textContent).toBe("Rejected m1.hippo refuses this text from now on.Warning: a copy stays");
  });

  it("merge sends the id and text, and shows the dropped lead-in", async () => {
    const { bodies } = openReview([makeItem("m1")], () => json({ into: "m9", droppedLeadIn: "Before a deploy:" }));
    const li = await row("m1");
    fireEvent.click(button(li, "Merge"));
    expect(button(li, "Send").getAttribute("aria-disabled")).toBe("true");
    expect(within(li).getByRole("textbox", { name: "Text that replaces both memories" })).toBeTruthy();
    type(li, "Id of the live memory", " m9 ");
    fireEvent.click(button(li, "Send"));
    await gone("m1");
    expect(bodies).toEqual([["/api/review/m1/merge", { into: "m9", content: "text of m1" }]]);
    expect(screen.getByRole("status").textContent).toBe("Merged m1 into m9.Dropped lead-in of m9: Before a deploy:");
  });

  it("shows the whole content and lead-in, not the preview, with the kind, reason, scope and date", async () => {
    const content = `${"word ".repeat(199)}tailword`;
    const leadIn = `${"lead ".repeat(59)}leadend`;
    openReview([makeItem("m1", { content, leadIn })]);
    const li = await row("m1");
    for (const part of [content, leadIn, "junk", "too short", "no scope", "22 Dec"]) expect(li.textContent).toContain(part);
    expect(li.textContent).not.toContain("preview only");
    expect(li.innerHTML).not.toMatch(/clamp|class="[^"]*\bell\b/);
  });

  it.each([
    ["merge", "sleep-merge: 3 sources", "3 sources"],
    ["instruction", "pattern:ignore-previous; outside-author:NONE", "reads as an instruction (ignore-previous), written by an outside author (NONE)"],
    ["lesson", "learned: revert", "learned from a revert"],
    ["lesson", "learned: codeowners", "learned from a change of code owners"],
  ] as const)("says a %s reason in plain words", async (kind, reason, words) => {
    openReview([makeItem("m1", { kind, reason, originalScope: "team:a" })]);
    const li = await row("m1");
    expect(li.textContent).toContain(words);
    expect(li.textContent).toContain("scope team:a");
  });

  it.each([
    [{ project: "payments", scope: "team:private:payments" }, null, "from project payments, scope team:private:payments, to company, asked by ana"],
    [{ project: null, scope: null }, "team:b", "from no project, scope company, to team:b, asked by ana"],
  ])("a promotion shows where it comes from and goes to (%o)", async (source, to, words) => {
    openReview([makeItem("m1", { kind: "promotion", reason: "promotion: raw", originalScope: to, source: { id: "s1", askedBy: "ana", ...source } })]);
    const li = await row("m1");
    expect(li.textContent).toContain(words);
    expect(li.textContent).not.toContain("raw");
  });

  it("sourceChanged: only Reject sends", async () => {
    const { bodies } = openReview([makeItem("m1", { sourceChanged: true })]);
    const li = await row("m1");
    expect(li.textContent).toContain("source changed");
    for (const label of ["Approve", "Edit", "Merge"]) {
      expect(button(li, label).getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(button(li, label));
    }
    expect(within(li).queryByRole("textbox")).toBeNull();
    expect(bodies).toEqual([]);
    fireEvent.click(button(li, "Reject"));
    await gone("m1");
    expect(bodies).toEqual([["/api/review/m1/reject", {}]]);
  });

  it.each([
    ["409", () => json({ error: "m1 is already approved" }, 409), "m1 is already approved", 2],
    ["500", () => json({ error: "store is busy" }, 500), "store is busy", 1],
    ["network error", () => Promise.reject(new TypeError("Failed to fetch")), "Failed to fetch", 1],
  ])("%s keeps the row and the typed text, and shows the alert", async (_name, post, message, readCount) => {
    const { server, reads } = openReview([makeItem("m1")], post);
    const li = await row("m1");
    fireEvent.click(button(li, "Edit"));
    type(li, "Text", "typed words");
    server.items = readCount === 2 ? [] : server.items;
    fireEvent.click(button(li, "Send"));
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    await waitFor(() => expect(reads()).toBe(readCount));
    await act(async () => {});
    expect(within(await row("m1")).getByRole<HTMLTextAreaElement>("textbox", { name: "Text" }).value).toBe("typed words");
  });

  it("two fast clicks send one request, and the buttons keep the focus meanwhile", async () => {
    const { bodies } = openReview([makeItem("m1")], () => new Promise<Response>(() => {}));
    const li = await row("m1");
    button(li, "Approve").focus();
    fireEvent.click(button(li, "Approve"));
    fireEvent.click(button(li, "Approve"));
    fireEvent.click(button(li, "Reject"));
    expect(bodies).toHaveLength(1);
    for (const label of ["Approve", "Reject", "Edit", "Merge"]) {
      expect(button(li, label).getAttribute("aria-disabled")).toBe("true");
      expect(button(li, label).hasAttribute("disabled")).toBe(false);
    }
    expect(document.activeElement).toBe(button(li, "Approve"));
  });

  it("a double click whose reply lands between the clicks decides one memory only", async () => {
    const { bodies } = openReview([makeItem("m1"), makeItem("m2")]);
    fireEvent.click(button(await row("m1"), "Approve"), { detail: 1 });
    await gone("m1");
    fireEvent.click(button(await row("m2"), "Approve"), { detail: 2 });
    expect(bodies).toEqual([["/api/review/m1/approve", {}]]);
  });

  it("a read keeps the row whose decision is in flight, so its late error and typed text stay", async () => {
    let answer = (_res: Response) => {};
    const { server, reads } = openReview([makeItem("m1"), makeItem("m2")], (url) =>
      url.pathname.includes("/m1/") ? new Promise<Response>((resolve) => (answer = resolve)) : json({}),
    );
    const li = await row("m1");
    fireEvent.click(button(li, "Edit"));
    type(li, "Text", "typed words");
    fireEvent.click(button(li, "Send"));
    server.items = server.items.filter((i) => i.id !== "m1");
    fireEvent.click(button(await row("m2"), "Approve"));
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => answer(json({ error: "store is busy" }, 500)));
    expect((await screen.findByRole("alert")).textContent).toContain("store is busy");
    expect(within(await row("m1")).getByRole<HTMLTextAreaElement>("textbox", { name: "Text" }).value).toBe("typed words");
  });

  it.each(["Edit", "Merge"])("%s shows each warning of the reply in the status", async (verb) => {
    openReview([makeItem("m1")], () => json({ warnings: ["a key was removed", "a token was removed"] }));
    const li = await row("m1");
    fireEvent.click(button(li, verb));
    if (verb === "Merge") type(li, "Id of the live memory", "m9");
    fireEvent.click(button(li, "Send"));
    await gone("m1");
    const said = screen.getByRole("status").textContent;
    expect(said).toContain("Warning: a key was removed");
    expect(said).toContain("Warning: a token was removed");
  });

  it("an item with no text has no buttons", async () => {
    openReview([makeItem("m1", { content: undefined, contentPreview: "" })]);
    const li = await row("m1");
    expect(li.textContent).toContain("This text belongs to one person.");
    expect(within(li).queryByRole("button")).toBeNull();
  });

  it("shows memory text as text, never as HTML", async () => {
    openReview([makeItem("m1", { content: "<img src=x onerror=alert(1)>" })]);
    const li = await row("m1");
    expect(li.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(li.querySelector("img")).toBeNull();
  });

  it("Load more shows only with next_cursor and adds the next page", async () => {
    const router = fetchRouter({
      "/api/review": (url) => json(url.searchParams.get("cursor") === "c1" ? { items: [makeItem("m2")] } : { items: [makeItem("m1")], next_cursor: "c1" }),
    });
    vi.stubGlobal("fetch", router.stub);
    window.history.replaceState(null, "", "#/review");
    render(<App />);
    const load = await screen.findByRole("button", { name: "Load more" });
    load.focus();
    fireEvent.click(load);
    const added = await row("m2");
    await row("m1");
    await waitFor(() => expect(document.activeElement).toBe(added));
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("a failed read shows the server's text with Retry", async () => {
    let fail = true;
    const router = fetchRouter({ "/api/review": () => (fail ? json({ error: "no store" }, 500) : json({ items: [] })) });
    vi.stubGlobal("fetch", router.stub);
    window.history.replaceState(null, "", "#/review");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("no store");
    expect(screen.queryByText("Nothing waits for review.")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Nothing waits for review.")).toBeTruthy();
  });

  it("#/review parses, and the arrow keys go through four views", async () => {
    expect(parseHash("#/review")).toEqual({ view: "review" });
    expect(routeHash({ view: "review" })).toBe("#/review");
    expect(parseHash("#/review/x")).toMatchObject({ view: "health" });
    openReview([]);
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(["health", "board", "lessons", "review"]);
    expect(radios[3].getAttribute("aria-label")).toBe("Review queue");
    expect(radios[3].getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(radios[3], { key: "ArrowLeft" });
    await waitFor(() => expect(window.location.hash).toBe("#/lessons"));
    window.history.replaceState(null, "", "#/review");
  });
});
