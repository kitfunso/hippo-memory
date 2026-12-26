import { useCallback, useEffect, useRef, useState } from "react";
import type { Ask } from "../../types.js";
import { errorMessage, fetchAsks } from "../../api/client.js";

const ASK_POLL_MS = 15_000;

/** What the lane shows: the asks on screen, the last failed read, and a read on demand. */
export interface AskLane {
  asks: Ask[];
  /** The last failed read; the asks on screen stay. */
  error: string | null;
  reload: () => Promise<void>;
}

/** The lane's asks: read on mount and whenever `refreshKey` changes, then 15 s after each read ends while the tab is visible. A reply older than the newest request is dropped; a failed read keeps the asks on screen. */
export function useAsks(refreshKey: number): AskLane {
  const [asks, setAsks] = useState<Ask[]>([]);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    try {
      const list = await fetchAsks();
      if (mine !== latest.current) return;
      setAsks(list.asks);
      setError(null);
    } catch (err) {
      if (mine === latest.current) setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  // One read at a time: the next starts 15 s after the last one ends, and a hidden tab skips it.
  useEffect(() => {
    let timer = 0;
    let stop = false;
    const tick = async () => {
      if (document.visibilityState === "visible") await reload();
      if (!stop) timer = window.setTimeout(tick, ASK_POLL_MS);
    };
    timer = window.setTimeout(tick, ASK_POLL_MS);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [reload]);

  return { asks, error, reload };
}
