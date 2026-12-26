import { useEffect, useState } from "react";

/** The clock, re-read every `tickMs`, so "5 min ago" labels move on without a refetch. */
export function useNow(tickMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), tickMs);
    return () => clearInterval(id);
  }, [tickMs]);
  return now;
}
