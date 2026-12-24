import type { LessonOrigin, LessonRow, LessonsPage } from "../../types";
import { fmt, plural } from "../Health/format";

export const MORE_STEP = 50;

export const LESSONS_LIMIT_MAX = 500;

export const CHIP_LABEL = {
  rule: "Rules you stated",
  mistake: "Failed commands",
  written: "Saved on purpose",
  teammate: "From teammates",
  auto: "Found automatically",
} satisfies Record<LessonOrigin, string>;

export const TAG_LABEL = {
  rule: "Rule you stated",
  mistake: "Failed command",
  written: "Saved on purpose",
  teammate: "From a teammate",
  auto: "Found automatically",
} satisfies Record<LessonOrigin, string>;

export const FORGET_HELP =
  "Forget deletes a lesson after 6 seconds. Its text cannot be brought back. A failed command that fails again teaches its lesson again.";

export const GUARD_HELP =
  "Copy guard prompt gives you text to paste to your coding agent. It asks for a test, a lint rule or a hook that catches the same mistake next time.";

export const EMPTY_STORE = "No memories yet. Lessons show up here as your agents work.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dayLabel(iso: string): string {
  const day = new Date(iso);
  return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
}

export function projectLabel(row: LessonRow): string {
  if (row.projectKey === "global") return "Global";
  return row.projectKey === "unassigned" ? "Unassigned" : row.projectName;
}

export function recalledText(retrievals: number): string {
  return retrievals === 0 ? "not recalled yet" : `recalled ${plural(retrievals, "time")}`;
}

export function cameBackText(cameBack: LessonRow["cameBack"]): string {
  if (cameBack === null) return "no failure record";
  if (cameBack.times === 0) return "came back 0 times";
  return `came back ${plural(cameBack.times, "time")} in ${plural(cameBack.sessions, "later session")}`;
}

export function summaryText({ total, linked, cameBack }: LessonsPage["mistakes"]): string | null {
  if (total === 0) return null;
  const learned = `${plural(total, "failed command")} learned in this window.`;
  const record = `${fmt(linked)} ${linked === 1 ? "has" : "have"} a failure record.`;
  const back = cameBack === 0 ? "None came back in a later session." : `${fmt(cameBack)} came back in a later session.`;
  return `${learned} ${record} ${back}`;
}

export function windowCount(page: LessonsPage): number {
  return Object.values(page.counts).reduce((sum, n) => sum + n, 0);
}

export function emptyText(page: LessonsPage): string {
  if (page.storeEmpty) return EMPTY_STORE;
  const kinds = windowCount(page) === 0 ? "lessons" : "lessons of these kinds";
  return `No ${kinds} in the last ${page.days} days.`;
}
