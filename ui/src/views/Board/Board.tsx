import { useCallback, useEffect, useRef, useState } from "react";
import type { CardListItem, CardStatus } from "../../types.js";
import { fetchCards, errorMessage } from "../../api/client.js";
import { PHONE_QUERY, useMediaQuery } from "../../hooks/useMediaQuery.js";
import { useNow } from "../../hooks/useNow.js";
import { AlertIcon, ChatIcon, RefreshIcon, StackIcon } from "../../components/icons.js";
import { CardDialog } from "./CardDialog.js";
import { NeedsYou } from "./NeedsYou.js";
import { LeaseNote, PHONE_STATUSES, STATUSES, STATUS_LABEL, StatusIcon } from "./status.js";
import { useAsks } from "./useAsks.js";
import { fullTime, lastActivity, when } from "./when.js";

function CardTile({ card, now, selected, onOpen }: { card: CardListItem; now: number; selected: boolean; onOpen: () => void }) {
  const active = lastActivity(card);
  const n = card.commentCount ?? 0;
  return (
    <li>
      <button type="button" data-card-id={card.id} className={selected ? "bd-card sel" : "bd-card"} onClick={onOpen}>
        <span className="bd-card-top">
          <StatusIcon status={card.status} />
          <span className="bd-card-title">{card.title}</span>
        </span>
        <span className="bd-card-meta">
          {card.assigneeRuntime && <span className="chip-rt">{card.assigneeRuntime}</span>}
          <LeaseNote card={card} now={now} />
          <span className="bd-card-end">
            {n > 0 && (
              <span className="bd-cc">
                <ChatIcon size={13} />
                {n}
                <span className="sr-only"> {n === 1 ? "message" : "messages"}</span>
              </span>
            )}
            <time dateTime={active} title={fullTime(active)}>{when(active, now)}</time>
          </span>
        </span>
      </button>
    </li>
  );
}

function Column({ status, cards, children }: { status: CardStatus; cards: number; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`bd-col-${status}`} className={cards === 0 ? "bd-col empty" : "bd-col"}>
      <h2 id={`bd-col-${status}`} className="bd-col-h">
        <StatusIcon status={status} />
        <span>{STATUS_LABEL[status]}</span>
        <span className="n">{cards}</span>
      </h2>
      {cards > 0 && <ul className="bd-list">{children}</ul>}
    </section>
  );
}

// Static blocks, so reduced motion needs no special case.
function Skeleton() {
  return (
    <div className="bd-cols" aria-busy="true">
      <span role="status" className="sr-only">Loading cards…</span>
      {[3, 2, 1].map((rows, i) => (
        <div key={i} className="bd-col" aria-hidden="true">
          <div className="bd-col-h"><span className="skel" style={{ width: 88, height: 12 }} /></div>
          <div className="bd-list">
            {Array.from({ length: rows }, (_, j) => (
              <div key={j} className="bd-card bd-skel">
                <span className="skel" style={{ width: "80%", height: 12 }} />
                <span className="skel" style={{ width: "45%", height: 10 }} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function Notice({ title, fail = false, children }: { title: string; fail?: boolean; children: React.ReactNode }) {
  return (
    <div className={fail ? "bd-notice fail" : "bd-notice"}>
      {fail ? <AlertIcon /> : <StackIcon />}
      <p className="bd-notice-t">{title}</p>
      {children}
    </div>
  );
}

/** Every card in the work queue: one column per status on desktop, one list grouped by status on phones. */
export function Board() {
  const [cards, setCards] = useState<CardListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadCount, setLoadCount] = useState(0);
  const [reopened, setReopened] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const latest = useRef(0);
  const readAt = useRef(0);
  const phone = useMediaQuery(PHONE_QUERY);
  const now = useNow(30_000);
  // The lane reads again with every Refresh, as the cards do, and on its own 15 s clock.
  const lane = useAsks(loadCount);

  // The one source of every tile.
  // Each reload reads the whole list; a reply older than the newest request is dropped.
  const load = useCallback(() => {
    latest.current += 1;
    const mine = latest.current;
    readAt.current = Date.now();
    fetchCards()
      .then((result) => {
        if (mine !== latest.current) return;
        setCards(result.cards);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (mine !== latest.current) return;
        setError(errorMessage(err));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    load();
  }, [load, loadCount]);

  // The lease line follows the clock, so the leases are read again as it moves; the open card reads with them.
  useEffect(() => {
    if (document.visibilityState === "visible" && now - readAt.current > 60_000) setLoadCount((n) => n + 1);
  }, [now]);

  // Button never disabled during a fetch: disabling it would drop keyboard focus.
  function refresh() {
    setError(null);
    setLoading(true);
    setLoadCount((n) => n + 1);
  }

  function openCard(id: string) {
    // A click on the open card keeps its dialog mounted, so it must bump the key that reloads the thread.
    if (id === selectedId) setReopened((n) => n + 1);
    setSelectedId(id);
    load();
  }

  function closeDialog() {
    setSelectedId(null);
    if (selectedId !== null) {
      frameRef.current?.querySelector<HTMLElement>(`[data-card-id="${selectedId}"]`)?.focus();
    }
  }

  const total = cards?.length ?? 0;
  // On a phone the lane is the first block of the list, so it scrolls away with it; it waits for the first card read so it never moves.
  const laneInList = phone && cards !== null && cards.length > 0;
  const laneWaits = phone && cards === null && error === null;
  const needsYou = <NeedsYou {...lane} now={now} phone={phone} onEmptied={() => titleRef.current?.focus()} />;

  return (
    <div className="bd">
      <div className="bd-bar">
        <h1 className="bd-h1" ref={titleRef} tabIndex={-1}>Board</h1>
        <span aria-live="polite" className="bd-total">
          {cards !== null ? `${total} ${total === 1 ? "card" : "cards"}` : ""}
        </span>
        <span className="spacer" />
        <button type="button" className="btn sm" aria-label="Refresh" aria-busy={loading} onClick={refresh}>
          <RefreshIcon />
          <span aria-hidden="true">{loading ? "Refreshing…" : "Refresh"}</span>
        </button>
      </div>
      {cards !== null && error !== null && (
        <div role="alert" className="bd-alert">
          <AlertIcon />
          <span>Refresh failed: {error}</span>
        </div>
      )}

      {!laneInList && !laneWaits && needsYou}
      <div className="bd-body" ref={frameRef}>
        {cards === null && error === null && <Skeleton />}
        {cards === null && error !== null && (
          <Notice title="Could not load cards" fail>
            <p role="alert" className="bd-notice-err">{error}</p>
            <p>Check that hippo dashboard is still running, then try again.</p>
            <button type="button" className="btn" onClick={refresh}>Try again</button>
          </Notice>
        )}
        {cards !== null && cards.length === 0 && (
          <Notice title="No cards yet">
            <p>Cards are units of agent work. Create one from a terminal; add --global on a dashboard started with --global:</p>
            <code className="bd-code">hippo card create --title "Fix a bug"</code>
          </Notice>
        )}
        {cards !== null && cards.length > 0 && (
          <div className="bd-cols">
            {laneInList && needsYou}
            {(phone ? PHONE_STATUSES : STATUSES).map((status) => {
              const inColumn = cards.filter((c) => c.status === status);
              return (
                <Column key={status} status={status} cards={inColumn.length}>
                  {inColumn.map((card) => (
                    <CardTile key={card.id} card={card} now={now} selected={card.id === selectedId} onOpen={() => openCard(card.id)} />
                  ))}
                </Column>
              );
            })}
          </div>
        )}
        {/* ponytail: no per-column cap or virtualisation; add one when the board sees a few hundred cards. */}
        {selectedId && <CardDialog key={selectedId} cardId={selectedId} phone={phone} refreshKey={loadCount + reopened} listCount={cards?.find((c) => c.id === selectedId)?.commentCount ?? 0} onClose={closeDialog} onPosted={load} />}
      </div>
    </div>
  );
}
