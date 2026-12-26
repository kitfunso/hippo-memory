import { useSyncExternalStore } from "react";
import type { LessonOrigin } from "./types";

export const LESSON_ORIGINS: readonly LessonOrigin[] = ["rule", "mistake", "written", "teammate", "auto"];

export const DEFAULT_ORIGINS: readonly LessonOrigin[] = ["rule", "mistake", "written", "teammate"];

export type Route =
  | { view: "board" }
  | { view: "review" }
  | { view: "lessons"; days: 7 | 30; origins: LessonOrigin[] }
  | { view: "health"; projectKey: string | null; memoryId: string | null };

export type LessonsRoute = Extract<Route, { view: "lessons" }>;

const OVERVIEW: Route = { view: "health", projectKey: null, memoryId: null };

export const LESSONS_ROUTE: LessonsRoute = { view: "lessons", days: 7, origins: [...DEFAULT_ORIGINS] };

function splitQuery(segment: string): [string, string] {
  const at = segment.indexOf("?");
  return at < 0 ? [segment, ""] : [segment.slice(0, at), segment.slice(at + 1)];
}

function lessonOrigins(text: string | null): LessonOrigin[] {
  const keys = text === null ? [] : text.split(",");
  const known = LESSON_ORIGINS.filter((o) => keys.includes(o));
  return text === null || known.length !== keys.length ? [...DEFAULT_ORIGINS] : known;
}

function lessonsRoute(query: string): LessonsRoute {
  const params = new URLSearchParams(query);
  return { view: "lessons", days: params.get("days") === "30" ? 30 : 7, origins: lessonOrigins(params.get("o")) };
}

function lessonsHash(route: LessonsRoute): string {
  const query: string[] = [];
  if (route.days !== 7) query.push(`days=${route.days}`);
  const origins = LESSON_ORIGINS.filter((o) => route.origins.includes(o));
  if (origins.join() !== DEFAULT_ORIGINS.join()) query.push(`o=${origins.join(",")}`);
  return query.length === 0 ? "#/lessons" : `#/lessons?${query.join("&")}`;
}

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter((p) => p !== "");
  const [head, query] = splitQuery(parts[0] ?? "");
  if (head === "lessons" && parts.length === 1) return lessonsRoute(query);
  if (parts[0] === "board" && parts.length === 1) return { view: "board" };
  if (parts[0] === "review" && parts.length === 1) return { view: "review" };
  if (parts[0] !== "p" || parts.length < 2) return OVERVIEW;
  try {
    const projectKey = decodeURIComponent(parts[1]);
    if (parts.length === 2) return { view: "health", projectKey, memoryId: null };
    if (parts.length === 4 && parts[2] === "m") {
      return { view: "health", projectKey, memoryId: decodeURIComponent(parts[3]) };
    }
  } catch {
    return OVERVIEW;
  }
  return OVERVIEW;
}

export function routeHash(route: Route): string {
  if (route.view === "board") return "#/board";
  if (route.view === "review") return "#/review";
  if (route.view === "lessons") return lessonsHash(route);
  if (route.projectKey === null) return "#/";
  const base = `#/p/${encodeURIComponent(route.projectKey)}`;
  return route.memoryId === null ? base : `${base}/m/${encodeURIComponent(route.memoryId)}`;
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("hashchange", listener);
  };
}

/** Moves to `route`; `replace` swaps the history entry so Back skips it. */
export function navigate(route: Route, opts: { replace?: boolean } = {}): void {
  const hash = routeHash(route);
  if (window.location.hash === hash || (hash === "#/" && window.location.hash === "")) return;
  if (opts.replace) {
    window.history.replaceState(null, "", hash);
    listeners.forEach((l) => l());
  } else {
    window.location.hash = hash;
  }
}

/** The overview route, for links and for the dead-link redirect. */
export const OVERVIEW_ROUTE: Route = OVERVIEW;

/** Re-renders on every hash change and returns the parsed route (stable between changes). */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => "");
  return parseHashCached(hash);
}

let cachedHash: string | null = null;
let cachedRoute: Route = OVERVIEW;

function parseHashCached(hash: string): Route {
  if (hash !== cachedHash) {
    cachedHash = hash;
    cachedRoute = parseHash(hash);
  }
  return cachedRoute;
}
