import { useEffect, useRef, useState } from "react";
import { fullTime, when } from "./when.js";

const HOLD_MS = 450;
const SHOW_MS = 3000;

/** A compact time ("5 min ago"). Hover shows the full time; on touch a long press shows it in place for 3 s.
 * Screen readers always get the full time. */
export function Stamp({ iso, now, prefix = "" }: { iso: string; now: number; prefix?: string }) {
  const [full, setFull] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const long = fullTime(iso);

  function pressStart(e: React.PointerEvent) {
    if (e.pointerType !== "touch") return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setFull(true);
      timer.current = window.setTimeout(() => setFull(false), SHOW_MS);
    }, HOLD_MS);
  }
  // Once the full time shows, lifting the finger must not cancel its hide timer.
  const pressEnd = () => {
    if (!full) window.clearTimeout(timer.current);
  };

  return (
    <time
      className="stamp"
      dateTime={iso}
      title={long}
      onPointerDown={pressStart}
      onPointerUp={pressEnd}
      onPointerLeave={pressEnd}
      onPointerCancel={pressEnd}
    >
      <span aria-hidden="true">{prefix}{full ? long : when(iso, now)}</span>
      <span className="sr-only">{prefix}{long}</span>
    </time>
  );
}
