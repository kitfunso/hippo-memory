import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAbort } from "../../api/client";

/** Shared snapshot state: a read response with a newer id makes every panel refetch. */
export interface SnapshotClock {
  /** Bumps whenever a read reports a snapshot newer than one already seen. */
  epoch: number;
  /** Highest snapshot id seen; read it in effects, never during render. */
  seen: { current: number };
  /** Records a response's id; false means the response is older than one already seen and must be dropped. */
  report: (id: number) => boolean;
}

/** Creates the clock; the provider calls this once. */
export function useSnapshotClockState(): SnapshotClock {
  const [epoch, setEpoch] = useState(0);
  const seen = useRef(-1);
  const report = useCallback((id: number) => {
    if (id < seen.current) return false;
    if (id > seen.current) {
      const first = seen.current < 0;
      seen.current = id;
      if (!first) setEpoch((e) => e + 1);
    }
    return true;
  }, []);
  return useMemo(() => ({ epoch, seen, report }), [epoch, report]);
}

/** What a panel's loader receives. */
export interface LoadOptions {
  signal: AbortSignal;
}

/** A panel's state and controls. */
export interface Panel<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  /** Refetch now, whatever the snapshot says (Retry, visibility refetch). */
  reload: () => void;
  /** Take a response fetched elsewhere (Refresh, an action's answer); false when it is older than data already seen. */
  accept: (data: T) => boolean;
  /** Wall-clock ms when `data` last arrived, or 0. */
  fetchedAt: number;
}

interface PanelState<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  key: string;
  fetchedAt: number;
}

export interface PanelOptions {
  keepPrevious?: boolean;
}

export function usePanelCore<T extends { snapshotId: number }>(
  clock: SnapshotClock,
  load: (opts: LoadOptions) => Promise<T>,
  depsKey: string,
  enabled = true,
  options: PanelOptions = {},
): Panel<T> {
  const keepPrevious = options.keepPrevious === true;
  const [state, setState] = useState<PanelState<T>>({ data: null, error: null, loading: enabled, key: depsKey, fetchedAt: 0 });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });
  const held = useRef<{ key: string; id: number } | null>(null);
  const forced = useRef(false);
  const { epoch, report, seen } = clock;

  useEffect(() => {
    if (!enabled) return;
    const h = held.current;
    if (!forced.current && h && h.key === depsKey && h.id >= seen.current) return;
    // The state drops the old key's data below, so `held` must stop naming it or a return to that key would skip its load.
    if (h && h.key !== depsKey) held.current = null;
    forced.current = false;
    const ctrl = new AbortController();
    setState((s) => ({ ...s, data: s.key === depsKey || keepPrevious ? s.data : null, error: null, loading: true, key: depsKey }));
    loadRef
      .current({ signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        if (!report(data.snapshotId)) {
          forced.current = true;
          setNonce((n) => n + 1);
          return;
        }
        held.current = { key: depsKey, id: data.snapshotId };
        setState({ data, error: null, loading: false, key: depsKey, fetchedAt: Date.now() });
      })
      .catch((err: Error) => {
        if (ctrl.signal.aborted || isAbort(err)) return;
        setState((s) => ({ ...s, error: err, loading: false }));
      });
    return () => ctrl.abort();
  }, [depsKey, epoch, nonce, enabled, keepPrevious, report, seen]);

  const reload = useCallback(() => {
    forced.current = true;
    setNonce((n) => n + 1);
  }, []);
  const accept = useCallback(
    (data: T) => {
      if (!report(data.snapshotId)) return false;
      held.current = { key: depsKey, id: data.snapshotId };
      setState({ data, error: null, loading: false, key: depsKey, fetchedAt: Date.now() });
      return true;
    },
    [report, depsKey],
  );

  const current = state.key === depsKey;
  const shown = current || keepPrevious;
  return {
    data: shown ? state.data : null,
    error: current ? state.error : null,
    loading: current ? state.loading : enabled,
    reload,
    accept,
    fetchedAt: shown ? state.fetchedAt : 0,
  };
}

export const STALE_MS = 30_000;

export function useStaleRefetch(fetchedAt: number, reload: () => void, enabled: boolean): void {
  const stamp = useRef(fetchedAt);
  useLayoutEffect(() => {
    stamp.current = fetchedAt;
  }, [fetchedAt]);
  useEffect(() => {
    if (!enabled) return;
    const stale = () => stamp.current > 0 && Date.now() - stamp.current > STALE_MS;
    if (stale()) reload();
    const onVisible = () => {
      if (document.visibilityState === "visible" && stale()) reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, reload]);
}
