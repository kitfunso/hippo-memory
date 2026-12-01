import { describe, it, expect, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { type LoadOptions, type Panel, usePanelCore, useSnapshotClockState } from "./usePanel";

interface Snap {
  snapshotId: number;
}

interface Props {
  depsKey: string;
  load: (opts: LoadOptions) => Promise<Snap>;
  enabled: boolean;
  keepPrevious?: boolean;
}

const fails = (message: string) => () => Promise.reject(new Error(message));
const hangs = () => new Promise<Snap>(() => {});

// Records every render's result: the stale frame between a key change and its effect is the thing under test.
function mountPanel(initial: Props) {
  const renders: Panel<Snap>[] = [];
  const view = renderHook(
    (props: Props) => {
      const clock = useSnapshotClockState();
      const panel = usePanelCore<Snap>(clock, props.load, props.depsKey, props.enabled, { keepPrevious: props.keepPrevious });
      renders.push(panel);
      return panel;
    },
    { initialProps: initial },
  );
  return { ...view, renders };
}

describe("usePanelCore key change", () => {
  it("a new key never shows the previous key's error, and reports loading while its load is pending", async () => {
    const { result, rerender, renders } = mountPanel({ depsKey: "a", load: fails("boom a"), enabled: true });
    await waitFor(() => expect(result.current.error?.message).toBe("boom a"));

    const before = renders.length;
    rerender({ depsKey: "b", load: hangs, enabled: true });

    const first = renders[before];
    expect(first.error).toBeNull();
    expect(first.loading).toBe(true);
    expect(first.data).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
  });

  it("a new key on a disabled panel reports not loading, even when the previous key was still loading", () => {
    const { result, rerender, renders } = mountPanel({ depsKey: "a", load: hangs, enabled: true });
    expect(result.current.loading).toBe(true);

    const before = renders.length;
    rerender({ depsKey: "b", load: hangs, enabled: false });

    expect(renders[before].loading).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("the same key keeps its error", async () => {
    const { result, rerender } = mountPanel({ depsKey: "a", load: fails("boom a"), enabled: true });
    await waitFor(() => expect(result.current.error?.message).toBe("boom a"));

    rerender({ depsKey: "a", load: hangs, enabled: true });

    expect(result.current.error?.message).toBe("boom a");
    expect(result.current.loading).toBe(false);
  });

  it("returning to a loaded key after another key's load was cut short loads it again", async () => {
    const loadA = vi.fn(() => Promise.resolve({ snapshotId: 1 }));
    const { result, rerender } = mountPanel({ depsKey: "a", load: loadA, enabled: true });
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    rerender({ depsKey: "b", load: hangs, enabled: true });
    rerender({ depsKey: "a", load: loadA, enabled: true });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(loadA).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual({ snapshotId: 1 });
    expect(result.current.error).toBeNull();
  });

  it("returning to a loaded key after another key's load failed loads it again without the failure", async () => {
    const loadA = vi.fn(() => Promise.resolve({ snapshotId: 1 }));
    const { result, rerender } = mountPanel({ depsKey: "a", load: loadA, enabled: true });
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    rerender({ depsKey: "b", load: fails("boom b"), enabled: true });
    await waitFor(() => expect(result.current.error?.message).toBe("boom b"));
    rerender({ depsKey: "a", load: loadA, enabled: true });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(loadA).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual({ snapshotId: 1 });
    expect(result.current.error).toBeNull();
  });
});

describe("usePanelCore keepPrevious", () => {
  const settles = (snapshotId: number) => () => Promise.resolve({ snapshotId });
  const kept = (over: Partial<Props>): Props => ({ depsKey: "a", load: settles(1), enabled: true, keepPrevious: true, ...over });

  it("a key change keeps the old data, loading, until the new data lands", async () => {
    const { result, rerender, renders } = mountPanel(kept({}));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    let land: (snap: Snap) => void = () => {};
    const before = renders.length;
    rerender(kept({ depsKey: "b", load: () => new Promise<Snap>((resolve) => (land = resolve)) }));

    for (const frame of renders.slice(before)) {
      expect(frame.data).toEqual({ snapshotId: 1 });
      expect(frame.loading).toBe(true);
      expect(frame.error).toBeNull();
    }
    expect(result.current.fetchedAt).toBeGreaterThan(0);

    await act(async () => {
      land({ snapshotId: 1 });
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toEqual({ snapshotId: 1 });
  });

  it("the new key's data replaces the old data when it lands", async () => {
    const { result, rerender } = mountPanel(kept({ load: settles(1) }));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    rerender(kept({ depsKey: "b", load: settles(2) }));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 2 }));
    expect(result.current.loading).toBe(false);
  });

  it("a failed new key keeps the old data and shows its error without the old key's", async () => {
    const { result, rerender } = mountPanel(kept({}));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    rerender(kept({ depsKey: "b", load: fails("boom b") }));
    await waitFor(() => expect(result.current.error?.message).toBe("boom b"));
    expect(result.current.data).toEqual({ snapshotId: 1 });
    expect(result.current.loading).toBe(false);
  });

  it("without keepPrevious a key change still drops the old data at once", async () => {
    const { result, rerender, renders } = mountPanel(kept({ keepPrevious: false }));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    const before = renders.length;
    rerender(kept({ depsKey: "b", load: hangs, keepPrevious: false }));

    expect(renders[before].data).toBeNull();
    expect(renders[before].fetchedAt).toBe(0);
    expect(result.current.data).toBeNull();
  });

  it("returning to the first key while the second loads loads the first again", async () => {
    const loadA = vi.fn(settles(1));
    const { result, rerender } = mountPanel(kept({ load: loadA }));
    await waitFor(() => expect(result.current.data).toEqual({ snapshotId: 1 }));

    rerender(kept({ depsKey: "b", load: hangs }));
    rerender(kept({ load: loadA }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(loadA).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual({ snapshotId: 1 });
  });
});
