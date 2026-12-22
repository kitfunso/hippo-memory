import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, fetchReview, postReview, type ReviewBody, type ReviewDone, type ReviewVerb } from "../../api/client";
import type { ReviewItem } from "../../types";
import { ReviewRowItem } from "./ReviewRow";

function useQueue() {
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
  const failed = useRef(new Set<string>());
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
        // A row with an error stays where it was, with what was typed in it.
        old?.forEach((item, at) => {
          if (failed.current.has(item.id) && !all.some((a) => a.id === item.id)) all.splice(at, 0, item);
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
    if (message === null) failed.current.delete(id);
    else failed.current.add(id);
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
  const drop = (id: string) => setItems((old) => old?.filter((i) => i.id !== id) ?? null);
  return { items, more, error, failures, load, loadMore, fail, drop };
}

interface Said {
  line: string;
  leadIn?: string;
}

function saidOf(id: string, verb: ReviewVerb, body: ReviewBody, done: ReviewDone): Said {
  if (verb === "approve") return { line: `Approved ${id}.` };
  if (verb === "reject") return { line: `Rejected ${id}.` };
  if (verb === "edit") return { line: `Approved ${id} with your text.` };
  const leadIn = done.droppedLeadIn && `Dropped lead-in of ${body.into}: ${done.droppedLeadIn}`;
  return { line: `Merged ${id} into ${body.into}.`, leadIn };
}

export function Review() {
  const queue = useQueue();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [said, setSaid] = useState<Said | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);

  // Runs before the row leaves, and leaves alone a focus the person has moved elsewhere.
  function passFocus(id: string) {
    const li = list.current?.querySelector(`li[data-review-id="${CSS.escape(id)}"]`);
    const at = document.activeElement;
    if (!li || (at !== document.body && !li.contains(at))) return;
    const next = li.nextElementSibling;
    (next instanceof HTMLElement ? next : heading.current)?.focus();
  }

  async function decide({ id }: ReviewItem, verb: ReviewVerb, body: ReviewBody) {
    // React re-renders between two clicks, so the second one meets a locked button.
    setBusy((old) => new Set(old).add(id));
    setSaid(null);
    queue.fail(id, null);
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
      <div className="rv">
        <p role="status" className="rv-said">
          {said?.line}
          {said?.leadIn && <span className="rv-dropped">{said.leadIn}</span>}
        </p>
        {items === null && error === null && <p className="rv-note">Loading the queue…</p>}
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
          <button type="button" className="btn rv-more" onClick={queue.loadMore}>
            Load more
          </button>
        )}
      </div>
    </>
  );
}
