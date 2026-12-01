import { LESSON_ORIGINS } from "../router";
import type { LessonRow, LessonsPage } from "../types";
import { type Handler, json } from "./fixtures";
import { makeRow } from "./memories";

export function makeLesson(id: string, over: Partial<LessonRow> = {}): LessonRow {
  return {
    ...makeRow(id, { content: `lesson ${id}`, retrievals: 3 }),
    origin: "written",
    sourceWords: null,
    projectKey: "p:hippo",
    projectName: "hippo",
    created: "2026-11-29T10:00:00.000Z",
    cameBack: null,
    ...over,
  };
}

function countsOf(all: readonly LessonRow[]): LessonsPage["counts"] {
  const counts = { rule: 0, mistake: 0, written: 0, teammate: 0, auto: 0 };
  for (const row of all) counts[row.origin]++;
  return counts;
}

function mistakesOf(all: readonly LessonRow[]): LessonsPage["mistakes"] {
  const mistakes = all.filter((r) => r.origin === "mistake");
  return {
    total: mistakes.length,
    linked: mistakes.filter((r) => r.cameBack !== null).length,
    cameBack: mistakes.filter((r) => (r.cameBack?.times ?? 0) > 0).length,
  };
}

export function makeLessonsPage(all: readonly LessonRow[], over: Partial<LessonsPage> = {}): LessonsPage {
  const origins = over.origins ?? ["rule", "mistake", "written", "teammate"];
  const chosen = all.filter((r) => origins.includes(r.origin));
  const limit = over.limit ?? 50;
  return {
    snapshotId: 1,
    storeEmpty: false,
    days: 7,
    origins,
    counts: countsOf(all),
    mistakes: mistakesOf(all),
    rows: chosen.slice(0, limit),
    total: chosen.length,
    limit,
    ...over,
  };
}

export function lessonsHandler(
  all: () => readonly LessonRow[],
  snapshot: () => number = () => 1,
  storeEmpty: () => boolean = () => false,
): Handler {
  return (url) => {
    const wanted = (url.searchParams.get("origins") ?? "").split(",");
    const origins = LESSON_ORIGINS.filter((o) => wanted.includes(o));
    const days = url.searchParams.get("days") === "30" ? 30 : 7;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    return json(makeLessonsPage(all(), { snapshotId: snapshot(), storeEmpty: storeEmpty(), days, origins, limit }));
  };
}
