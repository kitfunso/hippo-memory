import type { CardListItem } from "../../types.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const pad = (n: number): string => String(n).padStart(2, "0");

/** The local day: "20 Dec". */
export function dayLabel(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** The local day for a table of facts: "2026-12-20". */
export function isoDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local clock time: "23:10" today, "20 Dec 23:10" this year, "20 Dec 2025 23:10" before it. */
export function clock(iso: string, now: number): string {
  const d = new Date(iso);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === n.toDateString()) return hm;
  const day = dayLabel(iso);
  return d.getFullYear() === n.getFullYear() ? `${day} ${hm}` : `${day} ${d.getFullYear()} ${hm}`;
}

/** Compact past time: "just now", "5 min ago", "Today 23:10", "20 Dec 23:10". A future time reads "just now". */
export function when(iso: string, now: number): string {
  const secs = (now - Date.parse(iso)) / 1000;
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  const c = clock(iso, now);
  return c.length === 5 ? `Today ${c}` : c;
}

/** The full local time for a tooltip or a screen reader: "Sun 20 Dec 2026, 23:10:13". */
export function fullTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

/** The newest of a card's update, heartbeat and comment times. */
export function lastActivity(card: CardListItem): string {
  return [card.heartbeatAt, card.lastCommentAt ?? null].reduce<string>((a, b) => (b !== null && b > a ? b : a), card.updatedAt);
}

/** How long an ask has waited on Keith: "waiting under 1 min", "waiting 12 min", "waiting 2 h", "waiting 3 d". */
export function waited(iso: string, now: number): string {
  const mins = Math.floor((now - Date.parse(iso)) / 60_000);
  if (mins < 1) return "waiting under 1 min";
  if (mins < 60) return `waiting ${mins} min`;
  const hours = Math.floor(mins / 60);
  return hours < 48 ? `waiting ${hours} h` : `waiting ${Math.floor(hours / 24)} d`;
}
