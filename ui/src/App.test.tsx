import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "./App";
import { fetchRouter, json, makeDetail, makeOverview, makeProject } from "./testing/fixtures";
import { lessonsHandler, makeLesson } from "./testing/lessons";

const hippo = makeProject("hippo", { live: 500, atRisk: 50 });
const mure = makeProject("mure", { live: 200, atRisk: 4 });

beforeEach(() => {
  window.history.replaceState(null, "", "#/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
});

function overviewRoutes() {
  return fetchRouter({
    "/api/overview": () => json(makeOverview([hippo, mure])),
    "/api/projects/p%3Ahippo": () => json(makeDetail(hippo)),
  });
}

describe("App: Health overview", () => {
  it("T6: renders from /api/overview under an h1, and a project click goes to #/p/<key>", async () => {
    vi.stubGlobal("fetch", overviewRoutes().stub);
    render(<App />);

    expect(screen.getByRole("main").firstElementChild?.tagName).toBe("H1");
    expect(screen.getByRole("heading", { level: 1, name: "Memory health" })).toBeInTheDocument();
    expect(await screen.findByText("Total memories")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /hippo/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/p/p%3Ahippo"));
    expect(await screen.findByRole("heading", { level: 1, name: "hippo" })).toBeInTheDocument();
  });

  it("switches between the map and the projects table", async () => {
    vi.stubGlobal("fetch", overviewRoutes().stub);
    render(<App />);
    await screen.findByText("Total memories");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const grid = await screen.findByRole("grid", { name: "Projects table" });
    expect(grid).toHaveAttribute("aria-rowcount", "3");
    expect(screen.queryByRole("columnheader", { name: /team/i })).toBeNull();
  });
});

describe("App: dead links", () => {
  it("T12: a dead #/p/<key> link lands on the overview with the banner and a replaced hash", async () => {
    window.history.replaceState(null, "", "#/p/p%3Agone");
    const { stub } = fetchRouter({
      "/api/overview": () => json(makeOverview([hippo])),
      "/api/projects/p%3Agone": () => json({ error: "no such project" }, 404),
    });
    vi.stubGlobal("fetch", stub);
    render(<App />);

    expect(await screen.findByText("That project has no memories any more")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/");
    expect(await screen.findByText("Total memories")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Memory health" })).toBeInTheDocument();
  });
});

describe("App: Lessons", () => {
  const lessons = () => [makeLesson("m1"), makeLesson("m2", { origin: "mistake", cameBack: { times: 2, sessions: 1 } })];

  it("the Lessons radio opens the view, and ArrowRight goes through Review and wraps to Health", async () => {
    const { stub } = fetchRouter({
      "/api/overview": () => json(makeOverview([hippo])),
      "/api/lessons": lessonsHandler(lessons),
      "/api/review": () => json({ items: [] }),
    });
    vi.stubGlobal("fetch", stub);
    render(<App />);
    await screen.findByText("Total memories");

    fireEvent.click(screen.getByRole("radio", { name: "Lessons" }));
    expect(await screen.findByText("lesson m1")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/lessons");

    const radio = screen.getByRole("radio", { name: "Lessons" });
    radio.focus();
    fireEvent.keyDown(radio, { key: "ArrowRight" });
    await waitFor(() => expect(window.location.hash).toBe("#/review"));
    fireEvent.keyDown(screen.getByRole("radio", { name: "Review queue" }), { key: "ArrowRight" });
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    expect(screen.getByRole("radio", { name: "Memory health" })).toHaveFocus();
    expect(await screen.findByText("Total memories")).toBeInTheDocument();
  });
});
