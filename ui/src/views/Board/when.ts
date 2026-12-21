import type { CardListItem } from "../../types.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const pad = (n: number): string => String(n).padStart(2, "0");

/** Local clock time: "23:10" today, "20 Dec 23:10" this year, "20 Dec 2025 23:10" before it. */
export function clock(iso: string, now: number): string {
  const d = new Date(iso);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === n.toDateString()) return hm;
  const day = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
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
