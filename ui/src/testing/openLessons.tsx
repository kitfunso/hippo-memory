import { render } from "@testing-library/react";
import { vi } from "vitest";
import { App } from "../App";
import type { LessonRow } from "../types";
import { type Handler, fetchRouter, json, makeDetail, makeOverview, makeProject } from "./fixtures";
import { lessonsHandler } from "./lessons";
import { makeMemory, pageHandler } from "./memories";

export interface Gate {
  open: () => void;
}

export interface HarnessOptions {
  hash?: string;
  holdFirst?: boolean;
  pinSticks?: boolean;
  overviewTotal?: number;
  extra?: Record<string, Handler>;
}

interface GateParts {
  gate: Promise<void>;
  open: () => void;
}

export function newGate(): GateParts {
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { gate, open };
}

interface Server {
  rows: LessonRow[];
  snapshot: number;
  lessonGate: Promise<void> | null;
  overviewGate: Promise<void> | null;
}

function writeRoutes(server: Server, ids: readonly string[], pinSticks: boolean): Record<string, Handler> {
  const pin =
    (id: string): Handler =>
    (_url, init) => {
      const body: { pinned: boolean } = JSON.parse(String(init?.body));
      if (pinSticks) server.rows = server.rows.map((r) => (r.id === id ? { ...r, pinned: body.pinned } : r));
      server.snapshot++;
      return json(makeMemory(id, { snapshotId: server.snapshot, pinned: body.pinned }));
    };
  const forget =
    (id: string): Handler =>
    () => {
      server.rows = server.rows.filter((r) => r.id !== id);
      server.snapshot++;
      return json({ ok: true, id });
    };
  const pairs = ids.flatMap((id): [string, Handler][] => [
    [`/api/memory/${id}/pin`, pin(id)],
    [`/api/memory/${id}/forget`, forget(id)],
  ]);
  return Object.fromEntries(pairs);
}

function readRoutes(server: Server, total: number) {
  const hippo = makeProject("hippo", { live: total });
  const list = lessonsHandler(() => server.rows, () => server.snapshot, () => total === 0);
  return {
    "/api/overview": async () => {
      await server.overviewGate;
      return json(makeOverview(total === 0 ? [] : [hippo], { snapshotId: server.snapshot, total }));
    },
    "/api/lessons": async (url, init) => {
      await server.lessonGate;
      return list(url, init);
    },
    "/api/projects/p%3Ahippo": () => json(makeDetail(hippo, server.snapshot)),
    "/api/projects/p%3Ahippo/memories": pageHandler([], () => server.snapshot),
  } satisfies Record<string, Handler>;
}

export function openLessons(initial: readonly LessonRow[], opts: HarnessOptions = {}) {
  const first = opts.holdFirst === true ? newGate() : null;
  const server: Server = { rows: [...initial], snapshot: 1, lessonGate: first?.gate ?? null, overviewGate: null };
  const router = fetchRouter({
    ...readRoutes(server, opts.overviewTotal ?? 40),
    ...writeRoutes(server, initial.map((r) => r.id), opts.pinSticks !== false),
    ...opts.extra,
  });
  vi.stubGlobal("fetch", router.stub);
  window.history.replaceState(null, "", opts.hash ?? "#/lessons");
  const view = render(<App />);
  const holdLessons = (): Gate => {
    const held = newGate();
    server.lessonGate = held.gate;
    return { open: held.open };
  };
  const holdOverview = (): Gate => {
    const held = newGate();
    server.overviewGate = held.gate;
    return { open: held.open };
  };
  return {
    ...view,
    calls: router.calls,
    reads: () => router.calls.filter((c) => c.startsWith("/api/lessons")).length,
    hold: holdLessons,
    holdOverview,
    release: () => {
      first?.open();
      server.lessonGate = null;
    },
    setRows: (next: readonly LessonRow[]) => {
      server.rows = [...next];
    },
    serverRows: () => server.rows,
  };
}

export const lessonRow = (id: string): HTMLElement => {
  const li = document.querySelector<HTMLElement>(`li[data-lesson-id="${id}"]`);
  if (li === null) throw new Error(`no lesson row ${id}`);
  return li;
};
