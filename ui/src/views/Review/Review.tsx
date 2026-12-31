import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, fetchReview, postReview, type ReviewBody, type ReviewDone, type ReviewVerb } from "../../api/client";
import type { ReviewItem } from "../../types";
import { ReviewRowItem } from "./ReviewRow";

function useQueue() {
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
  // Rows a read must not take away: a decision in flight, or one that failed.
  const kept = useRef(new Set<string>());
  const pages = useRef(1);
  const latest = useRef(0);

  // Reads every page on screen again, so a decision does not drop the pages "Load more" added.
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const all: ReviewItem[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < pages.current; page++) {
        const read = await fetchReview(cursor);
        all.push(...read.items);
        cursor = read.next_cursor;
        if (cursor === undefined) break;
      }
      if (mine !== latest.current) return;
      setItems((old) => {
        // A kept row stays where it was, with what was typed in it.
        old?.forEach((item, at) => {
          if (kept.current.has(item.id) && !all.some((a) => a.id === item.id)) all.splice(at, 0, item);
        });
        return all;
      });
      setMore(cursor !== undefined);
      setError(null);
    } catch (err) {
      if (mine === latest.current) setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const fail = useCallback((id: string, message: string | null) => {
    setFailures((old) => {
      const next = new Map(old);
      if (message === null) next.delete(id);
      else next.set(id, message);
      return next;
    });
  }, []);

  const loadMore = () => {
    pages.current += 1;
    setMore(false);
    void load();
  };
  const hold = (id: string) => {
    kept.current.add(id);
    fail(id, null);
  };
  const drop = (id: string) => {
    kept.current.delete(id);
    setItems((old) => old?.filter((i) => i.id !== id) ?? null);
  };
  return { items, more, error, failures, load, loadMore, hold, fail, drop };
}

interface Said {
  line: string;
  notes: string[];
}

function saidOf(id: string, verb: ReviewVerb, body: ReviewBody, done: ReviewDone): Said {
  const notes = (done.warnings ?? []).map((warning) => `Warning: ${warning}`);
  if (verb === "approve") return { line: `Approved ${id}.`, notes };
  if (verb === "reject") return { line: `Rejected ${id}.`, notes: [...(done.refusedText ?? []), ...notes] };
  if (verb === "edit") return { line: `Approved ${id} with your text.`, notes };
  if (done.droppedLeadIn) notes.unshift(`Dropped lead-in of ${body.into}: ${done.droppedLeadIn}`);
  return { line: `Merged ${id} into ${body.into}.`, notes };
}

export function Review() {
  const queue = useQueue();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [said, setSaid] = useState<Said | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const rowOf = (id: string) => list.current?.querySelector<HTMLElement>(`li[data-review-id="${CSS.escape(id)}"]`);
  // The ids on screen when "Load more" was pressed; its button leaves, so the first new row takes the focus.
  const [before, setBefore] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const added = before && queue.items?.find((item) => !before.has(item.id));
    if (!added) return;
    setBefore(null);
    if (document.activeElement === document.body) rowOf(added.id)?.focus();
  }, [before, queue.items]);
  function showMore() {
    setBefore(new Set(queue.items?.map((item) => item.id)));
    queue.loadMore();
  }

  // Runs before the row leaves, and leaves alone a focus the person has moved elsewhere.
  function passFocus(id: string) {
    const li = rowOf(id);
    const at = document.activeElement;
    if (!li || (at !== document.body && !li.contains(at))) return;
    const next = li.nextElementSibling;
    (next instanceof HTMLElement ? next : heading.current)?.focus();
  }

  async function decide({ id }: ReviewItem, verb: ReviewVerb, body: ReviewBody) {
    // React re-renders between two clicks, so the second one meets a locked button.
    setBusy((old) => new Set(old).add(id));
    setSaid(null);
    queue.hold(id);
    try {
      const done = await postReview(id, verb, body);
      passFocus(id);
      queue.drop(id);
      setSaid(saidOf(id, verb, body, done));
      await queue.load();
    } catch (err) {
      queue.fail(id, errorMessage(err));
      if (err instanceof ApiError && err.status === 409) await queue.load();
    } finally {
      setBusy((old) => new Set([...old].filter((other) => other !== id)));
    }
  }

  const { items, more, error, failures } = queue;
  return (
    <>
      <h1 className="rv-title" ref={heading} tabIndex={-1}>
        Review queue
      </h1>
      {/* Outside the scroller, so the result of a decision is on screen wherever the row was. */}
      <p role="status" className="rv-said">
        {said?.line}
        {said?.notes.map((note, at) => (
          <span key={at} className="rv-note-line">
            {note}
          </span>
        ))}
      </p>
      <div className="rv">
        {items === null && error === null && (
          <p className="rv-note" role="status">
            Loading the queue…
          </p>
        )}
        {error !== null && (
          <div className="rv-alert" role="alert">
            <span>Could not load the queue: {error}</span>
            <button type="button" className="btn" onClick={() => void queue.load()}>
              Retry
            </button>
          </div>
        )}
        {items?.length === 0 && !more && error === null && <p className="rv-note">Nothing waits for review.</p>}
        {items !== null && items.length > 0 && (
          <ul className="rv-list" ref={list}>
            {items.map((item) => (
              <ReviewRowItem key={item.id} item={item} busy={busy.has(item.id)} failure={failures.get(item.id)} onDecide={decide} />
            ))}
          </ul>
        )}
        {more && (
          <button type="button" className="btn rv-more" onClick={showMore}>
            Load more
          </button>
        )}
      </div>
    </>
  );
}
