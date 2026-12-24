import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { errorMessage, fetchLessons } from "../../api/client";
import { LESSON_ORIGINS, type LessonsRoute, navigate } from "../../router";
import type { LessonOrigin, LessonsPage } from "../../types";
import { type ActionsValue, useActions } from "../Health/actions";
import { fmt } from "../Health/format";
import { useHealth } from "../Health/HealthContext";
import { PIN_HELP } from "../Health/MemoryDrawer";
import { type LoadOptions, type Panel, usePanelCore, useStaleRefetch } from "../Health/usePanel";
import { LessonRowItem } from "./LessonRow";
import {
  CHIP_LABEL,
  FORGET_HELP,
  GUARD_HELP,
  LESSONS_LIMIT_MAX,
  MORE_STEP,
  emptyText,
  summaryText,
  windowCount,
} from "./lessonWords";
import { rememberOpened, useLessonFocus } from "./useLessonFocus";
import { useLessonHold } from "./useLessonHold";

interface Refresh {
  refreshing: boolean;
  failure: string | null;
  run: () => void;
}

function useRefresh(panel: Panel<LessonsPage>, route: LessonsRoute, limit: number, key: string): Refresh {
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const busy = useRef(false);
  const latest = useRef({ key, accept: panel.accept });
  useLayoutEffect(() => {
    latest.current = { key, accept: panel.accept };
  });
  const { days, origins } = route;
  const run = useCallback(() => {
    if (busy.current) return;
    busy.current = true;
    setRefreshing(true);
    setFailure(null);
    const started = latest.current.key;
    fetchLessons({ days, origins, limit, fresh: true })
      .then((page) => {
        if (latest.current.key === started) latest.current.accept(page);
      })
      .catch((err: Error) => setFailure({ key: started, message: errorMessage(err) }))
      .finally(() => {
        busy.current = false;
        setRefreshing(false);
      });
  }, [days, origins, limit]);
  return { refreshing, failure: failure?.key === key ? failure.message : null, run };
}

function Toolbar({ route, refresh }: { route: LessonsRoute; refresh: Refresh }) {
  return (
    <div className="ls-bar">
      <label className="sr-only" htmlFor="lessons-window">
        Window
      </label>
      <select
        id="lessons-window"
        className="ctl"
        value={route.days}
        onChange={(e) => navigate({ ...route, days: e.target.value === "30" ? 30 : 7 }, { replace: true })}
      >
        <option value={7}>Last 7 days</option>
        <option value={30}>Last 30 days</option>
      </select>
      <button type="button" className="btn" onClick={refresh.run}>
        {refresh.refreshing ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );
}

function Chips({ route, counts }: { route: LessonsRoute; counts: LessonsPage["counts"] | null }) {
  const hint = useId();
  const { origins } = route;
  const toggle = (origin: LessonOrigin) => {
    const on = origins.includes(origin);
    if (on && origins.length === 1) return;
    const next = LESSON_ORIGINS.filter((o) => (o === origin ? !on : origins.includes(o)));
    navigate({ ...route, origins: next }, { replace: true });
  };
  return (
    <div className="chips ls-chips" role="group" aria-label="Lesson kinds">
      {LESSON_ORIGINS.map((origin) => {
        const on = origins.includes(origin);
        const last = on && origins.length === 1;
        return (
          <button
            key={origin}
            type="button"
            className="chip"
            aria-pressed={on}
            aria-disabled={last || undefined}
            aria-describedby={last ? hint : undefined}
            onClick={() => toggle(origin)}
          >
            {CHIP_LABEL[origin]} <span className="n">{counts ? fmt(counts[origin]) : ""}</span>
          </button>
        );
      })}
      <span id={hint} className="sr-only">
        At least one kind stays on
      </span>
    </div>
  );
}

interface EmptyProps {
  page: LessonsPage;
  onWiden: () => void;
}

function Empty({ page, onWiden }: EmptyProps) {
  const widen = page.days === 7 && windowCount(page) === 0 && !page.storeEmpty;
  return (
    <div className="ls-empty">
      <p>{emptyText(page)}</p>
      {widen && (
        <button type="button" className="btn" onClick={onWiden}>
          Show the last 30 days
        </button>
      )}
    </div>
  );
}

function Notes({ panel, refresh }: { panel: Panel<LessonsPage>; refresh: Refresh }) {
  return (
    <>
      {(panel.loading || refresh.refreshing) && (
        <p className="ls-status" role="status">
          Loading lessons…
        </p>
      )}
      {panel.error && (
        <div className="ls-alert" role="alert">
          <p>Could not load lessons: {errorMessage(panel.error)}</p>
          <button type="button" className="btn" onClick={panel.reload}>
            Retry
          </button>
        </div>
      )}
      {refresh.failure !== null && (
        <p className="ls-alert" role="alert">
          Refresh failed: {refresh.failure}
        </p>
      )}
    </>
  );
}

interface MoreProps {
  page: LessonsPage;
  limit: number;
  loading: boolean;
  onMore: () => void;
}

function More({ page, limit, loading, onMore }: MoreProps) {
  if (page.rows.length >= LESSONS_LIMIT_MAX && page.total > page.rows.length) {
    return (
      <p className="ls-help">
        Showing the first {LESSONS_LIMIT_MAX} of {fmt(page.total)}. Pick fewer kinds or a shorter window to see the rest.
      </p>
    );
  }
  if (page.rows.length >= page.total || limit >= LESSONS_LIMIT_MAX) return null;
  return (
    <div className="ls-more">
      <button type="button" className="btn" onClick={onMore}>
        {loading ? "Loading…" : "Show more"}
      </button>
    </div>
  );
}

interface LessonsData {
  panel: Panel<LessonsPage>;
  key: string;
  limit: number;
  raise: () => void;
}

function useLessonsData(route: LessonsRoute): LessonsData {
  const { days, origins } = route;
  const { clock } = useHealth();
  const routeKey = `${days}|${origins.join()}`;
  const [more, setMore] = useState({ routeKey, limit: MORE_STEP });
  if (more.routeKey !== routeKey) setMore({ routeKey, limit: MORE_STEP });
  const limit = more.routeKey === routeKey ? more.limit : MORE_STEP;
  const key = `${routeKey}|${limit}`;
  const load = ({ signal }: LoadOptions) => fetchLessons({ days, origins, limit, signal });
  const panel = usePanelCore<LessonsPage>(clock, load, key, true, { keepPrevious: true });
  useStaleRefetch(panel.fetchedAt, panel.reload, true);
  return { panel, key, limit, raise: () => setMore({ routeKey, limit: limit + MORE_STEP }) };
}

interface ResultsProps {
  page: LessonsPage;
  loading: boolean;
  busy: boolean;
  limit: number;
  overlay: ActionsValue["overlay"];
  onMore: () => void;
}

function Results({ page, loading, busy, limit, overlay, onMore }: ResultsProps) {
  return (
    <>
      <p className="ls-help">Pin a lesson to approve it. {PIN_HELP}</p>
      <p className="ls-help">{FORGET_HELP}</p>
      <p className="ls-help">{GUARD_HELP}</p>
      <ul className="ls-list" aria-busy={busy || undefined}>
        {page.rows.map((row) => (
          <LessonRowItem key={row.id} row={row} overlay={overlay.get(row.id)} onOpen={rememberOpened} />
        ))}
      </ul>
      <More page={page} limit={limit} loading={loading} onMore={onMore} />
    </>
  );
}

export function Lessons({ route }: { route: LessonsRoute }) {
  const { overlay } = useActions();
  const { panel, key, limit, raise } = useLessonsData(route);
  const refresh = useRefresh(panel, route, limit, key);
  const page = panel.data;
  const ids = useLessonHold(page);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focus = useLessonFocus(root, heading, ids, page !== null, panel.loading);
  const summary = page ? summaryText(page.mistakes) : null;
  const showMore = () => {
    if (panel.loading) return;
    focus.expectMore(ids.length);
    raise();
  };

  return (
    <>
      <h1 className="ls-title" ref={heading} tabIndex={-1}>
        Lessons
      </h1>
      <div className="ls" ref={root} onFocus={focus.onFocus}>
        <Toolbar route={route} refresh={refresh} />
        <Chips route={route} counts={page?.counts ?? null} />
        {summary !== null && <p className="ls-sum">{summary}</p>}
        <Notes panel={panel} refresh={refresh} />
        {page && page.rows.length === 0 && !panel.loading && (
          <Empty page={page} onWiden={() => navigate({ ...route, days: 30 }, { replace: true })} />
        )}
        {page && page.rows.length > 0 && (
          <Results
            page={page}
            loading={panel.loading}
            busy={panel.loading || refresh.refreshing}
            limit={limit}
            overlay={overlay}
            onMore={showMore}
          />
        )}
      </div>
    </>
  );
}
