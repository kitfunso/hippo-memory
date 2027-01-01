// The drawer's "Came from" row: what the server says about a memory's source, as a person reads it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { json } from "../../testing/fixtures";
import { makeMemory } from "../../testing/memories";
import { makeRows, openHippo } from "../../testing/openHippo";
import type { MemoryDetail, MemorySource } from "../../types";
import { isoDay } from "../Board/when";

const DAY = "2026-12-30T12:00:00.000Z";
const CHAT = "made-up-chat-id";
const SENTENCE = `A chat (session summary), saved on ${isoDay(DAY)}.`;

beforeEach(() => {
  window.history.replaceState(null, "", "#/");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openMemory(detail: MemoryDetail) {
  openHippo(makeRows(3), { memoryId: "m1", extra: { "/api/memory/m1": () => json(detail) } });
  const drawer = await screen.findByRole("dialog", { name: /Memory m1/ });
  await within(drawer).findByRole("button", { name: "Forget" });
  return drawer;
}

// SAFETY: each dt of the drawer is followed by its dd.
const cameFrom = (drawer: HTMLElement) => within(drawer).getByText("Came from").nextElementSibling as HTMLElement;

const withSource = (source: MemorySource) => makeMemory("m1", { source });

describe("memory drawer: where a memory came from", () => {
  it.each([
    ["is on the hub's computer", true, `${SENTENCE} Its file is on the computer that runs this hub.`],
    ["was not found", false, `${SENTENCE} Hippo did not find its file in the folders of Claude Code, Codex or Copilot CLI.`],
    ["is not known of", null, SENTENCE],
  ])("names a chat whose file %s, with its id", async (_what, fileHere, sentence) => {
    const source = { words: "session summary", chat: { id: CHAT, day: DAY, fileHere }, madeFrom: [] };
    const row = cameFrom(await openMemory(withSource(source)));

    expect(row.textContent).toBe(`${sentence}${CHAT}`);
    expect(within(row).getByText(CHAT)).toHaveClass("mono");
  });

  it("has a button for each memory it was made from, and opens the one that is clicked", async () => {
    const words = "2 other memories (merge of related memories)";
    const drawer = await openMemory(withSource({ words, chat: null, madeFrom: ["m2", "m3"] }));
    const row = cameFrom(drawer);
    expect(row).toHaveTextContent(words);
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["View m2", "View m3"]);

    fireEvent.click(within(row).getByRole("button", { name: "View m3" }));

    const opened = await screen.findByRole("dialog", { name: /Memory m3/ });
    expect(within(opened).getByRole("heading", { level: 2 })).toHaveFocus();
    expect(window.location.hash).toBe("#/p/p%3Ahippo/m/m3");
  });

  it("says in words that hippo noted nothing, with no button", async () => {
    const words = "Hippo did not note where this came from";
    const row = cameFrom(await openMemory(withSource({ words, chat: null, madeFrom: [] })));

    expect(row.textContent).toBe(words);
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });

  it("leaves the row out for an answer from an older hippo, and still opens", async () => {
    const { source: _none, ...older } = makeMemory("m1");
    const drawer = await openMemory(older);

    expect(within(drawer).getByText("Created")).toBeInTheDocument();
    expect(within(drawer).queryByText("Came from")).not.toBeInTheDocument();
  });
});
