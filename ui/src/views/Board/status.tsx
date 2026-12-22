import type { Card, CardStatus } from "../../types.js";
import { isLeaseExpired } from "./lease.js";
import { clock } from "./when.js";

/** Desktop column order: the work flows left to right. */
export const STATUSES: readonly CardStatus[] = ["backlog", "ready", "running", "blocked", "review", "done", "shelved"];

/** Phone list order: what needs a person first, then live work, then the rest. */
export const PHONE_STATUSES: readonly CardStatus[] = ["blocked", "review", "running", "ready", "backlog", "done", "shelved"];

export const STATUS_LABEL = {
  backlog: "Backlog",
  ready: "Ready",
  running: "Running",
  blocked: "Blocked",
  review: "Review",
  done: "Done",
  shelved: "Shelved",
} as const satisfies Record<CardStatus, string>;

// Shapes, not only colour, tell the states apart: dashed, open, half, three-quarter, alert, check, slash.
function Mark({ status }: { status: CardStatus }) {
  const ring = <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />;
  switch (status) {
    case "backlog":
      return <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.2 2" />;
    case "ready":
      return ring;
    case "running":
      return <>{ring}<path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" /></>;
    case "review":
      return <>{ring}<path d="M7 7V3.5a3.5 3.5 0 1 1-3.5 3.5z" fill="currentColor" /></>;
    case "blocked":
      return (
        <>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path d="M7 4v3.6" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="7" cy="10" r="0.9" fill="#fff" />
        </>
      );
    case "done":
      return (
        <>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path d="M4.4 7.2l1.8 1.8 3.4-3.6" fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case "shelved":
      return <>{ring}<path d="M3.4 10.6l7.2-7.2" stroke="currentColor" strokeWidth="1.5" /></>;
  }
}

/** The status glyph; decorative, so the label beside it names the status. */
export function StatusIcon({ status }: { status: CardStatus }) {
  return (
    <svg className={`st-ic st-${status}`} width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <Mark status={status} />
    </svg>
  );
}

export function StatusPill({ status }: { status: CardStatus }) {
  return (
    <span className={`st-pill st-${status}`}>
      <StatusIcon status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}

/** The lease line of a running card, risk-coloured once the lease has run out; nothing for other states. */
export function LeaseNote({ card, now }: { card: Card; now: number }) {
  if (card.status !== "running") return null;
  if (card.leaseUntil === null || isLeaseExpired(card, now)) {
    return (
      <span className="lease out">
        <span className="dot" aria-hidden="true" />
        Lease expired
      </span>
    );
  }
  return <span className="lease">Lease until {clock(card.leaseUntil, now)}</span>;
}
