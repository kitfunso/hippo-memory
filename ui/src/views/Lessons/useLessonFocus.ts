import { type FocusEvent, type RefObject, useEffect, useRef } from "react";

interface OpenedEntry {
  readonly lessonOpened?: string;
}

export function rememberOpened(id: string): void {
  const entry: OpenedEntry = { lessonOpened: id };
  window.history.replaceState(entry, "", window.location.href);
}

function takeOpened(): string | null {
  const entry: OpenedEntry | null = window.history.state;
  const id = entry?.lessonOpened ?? null;
  if (id !== null) window.history.replaceState(null, "", window.location.href);
  return id;
}

interface Tracked {
  id: string;
  order: readonly string[];
}

export interface LessonFocus {
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  expectMore: (shown: number) => void;
}

function linkFor(root: HTMLElement | null, id: string | undefined): HTMLElement | null {
  if (root === null || id === undefined) return null;
  return [...root.querySelectorAll<HTMLElement>("[data-link-id]")].find((el) => el.dataset.linkId === id) ?? null;
}

function survivor({ id, order }: Tracked, ids: readonly string[]): string | undefined {
  const at = order.indexOf(id);
  const nearest = [...order.slice(at + 1), ...order.slice(0, at).reverse()];
  return nearest.find((other) => ids.includes(other));
}

const focusLost = (): boolean => document.activeElement === null || document.activeElement === document.body;

export function useLessonFocus(
  root: RefObject<HTMLElement | null>,
  heading: RefObject<HTMLElement | null>,
  ids: readonly string[],
  ready: boolean,
  loading: boolean,
): LessonFocus {
  const tracked = useRef<Tracked | null>(null);
  const moreFrom = useRef<number | null>(null);
  const back = useRef<string | null>(null);

  useEffect(() => {
    back.current ??= takeOpened();
  }, []);

  useEffect(() => {
    if (!ready || back.current === null) return;
    const id = back.current;
    back.current = null;
    (linkFor(root.current, ids.includes(id) ? id : undefined) ?? heading.current)?.focus();
  }, [ready, ids, root, heading]);

  useEffect(() => {
    const last = tracked.current;
    if (last === null || ids.includes(last.id)) return;
    tracked.current = null;
    if (focusLost()) (linkFor(root.current, survivor(last, ids)) ?? heading.current)?.focus();
  }, [ids, root, heading]);

  useEffect(() => {
    const from = moreFrom.current;
    if (from === null || loading) return;
    moreFrom.current = null;
    if (ids.length > from) linkFor(root.current, ids[from])?.focus();
  }, [ids, loading, root]);

  return {
    onFocus(e) {
      const row = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-lesson-id]") : null;
      const id = row?.dataset.lessonId;
      tracked.current = id === undefined ? null : { id, order: ids };
    },
    expectMore(shown) {
      moreFrom.current = shown;
    },
  };
}
