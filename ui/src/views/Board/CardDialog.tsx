import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CardComment, CardDetail } from "../../types.js";
import { fetchCardDetail, errorMessage } from "../../api/client.js";
import { PRIMARY_COARSE_QUERY, SHORT_TOUCH_QUERY, useIsPhone, useMediaQuery } from "../../hooks/useMediaQuery.js";
import { useNow } from "../../hooks/useNow.js";
import { useFocusTrap, useBodyScrollLock, useKeyboardInset } from "../../hooks/useModalSheet.js";
import { SheetHandle } from "../../components/SheetHandle.js";
import { AlertIcon, CheckIcon, CloseIcon, CopyIcon } from "../../components/icons.js";
import { CommentBox } from "./CommentBox.js";
import { CardDetails } from "./CardDetails.js";
import { CardThread } from "./CardThread.js";
import { Stamp } from "./Stamp.js";
import { LeaseNote, StatusPill } from "./status.js";

interface CardDialogProps {
  cardId: string;
  refreshKey: number;
  onClose: () => void;
  /** Called when a send succeeds, even after this panel has closed, and when a retry of a failed detail load succeeds. */
  onPosted: () => void;
}

/** The card id, once, with a copy button; the id text selects whole on a tap where the clipboard is refused. */
function CardId({ id }: { id: string }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  useEffect(() => {
    if (copied === "") return;
    const t = window.setTimeout(() => setCopied(""), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);
  function copy() {
    if (!navigator.clipboard) return setCopied("no");
    navigator.clipboard.writeText(id).then(() => setCopied("yes"), () => setCopied("no"));
  }
  return (
    <div className="cd-id">
      <span className="mono">{id}</span>
      <button type="button" className="icon-btn" aria-label="Copy card id" title="Copy card id" onClick={copy}>
        {copied === "yes" ? <CheckIcon /> : <CopyIcon />}
      </button>
      <span role="status" className={copied === "no" ? "cd-id-note" : "sr-only"}>
        {copied === "yes" ? "Card id copied" : copied === "no" ? "Could not copy" : ""}
      </span>
    </div>
  );
}

function sheetStyle(keyboard: number, sheet: boolean): React.CSSProperties | undefined {
  if (keyboard === 0) return undefined;
  // With the keyboard up, the sheet fills the room above it; on a small phone 92% would leave no room for the thread.
  return sheet ? { bottom: keyboard, height: `calc(100dvh - ${keyboard}px - 8px)` } : { bottom: keyboard };
}

/** A card's title, status and messages with its composer: a side panel on desktop, a modal bottom sheet on phones. */
export function CardDialog({ cardId, refreshKey, onClose, onPosted }: CardDialogProps) {
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [titleOpen, setTitleOpen] = useState(false);
  const retrying = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const titleId = useId();
  const narrow = useIsPhone();
  const shortTouch = useMediaQuery(SHORT_TOUCH_QUERY);
  const phone = narrow || shortTouch;
  // The sheet keys on width or a short touch screen; Enter and the keyboard inset key on a finger.
  const touch = useMediaQuery(PRIMARY_COARSE_QUERY);
  const now = useNow(30_000);
  useFocusTrap(panelRef, phone);
  useBodyScrollLock(phone);
  const keyboard = useKeyboardInset(phone || touch);

  // The stored comment shows at once, newest first as the server orders them, unless a reload already holds its id.
  function showSent(comment: CardComment) {
    pinned.current = true;
    setDetail(
      (d) => d && (d.comments.some((c) => c.id === comment.id) ? d : { ...d, comments: [comment, ...d.comments] }),
    );
    setReload((n) => n + 1);
  }

  useEffect(() => {
    let ignore = false;
    setError(null);
    fetchCardDetail(cardId)
      .then((result) => {
        if (ignore) return;
        setDetail(result);
        // The list is the only source of tile activity, so a detail that arrives late is read back into it.
        if (retrying.current) {
          retrying.current = false;
          onPosted();
        }
      })
      .catch((err) => {
        if (!ignore) setError(errorMessage(err));
      });
    return () => {
      ignore = true;
    };
  }, [cardId, refreshKey, reload, onPosted]);

  // On a phone the whole sheet scrolls, else only the thread.
  const kb = phone && keyboard > 0;
  const ready = detail !== null;

  // Open on the newest message, and follow the thread down only while the reader is at the bottom or just sent.
  const count = detail?.comments.length ?? -1;
  useLayoutEffect(() => {
    const el = phone ? panelRef.current : scrollRef.current;
    if (el && count >= 0 && pinned.current) el.scrollTop = el.scrollHeight;
  }, [count, phone]);

  // A keyboard, an error row or a taller composer resizes the panel or a part of it; a reader at the bottom stays there.
  // The composer mounts with the detail, so `ready` observes again.
  useEffect(() => {
    const panel = panelRef.current;
    const el = phone ? panel : scrollRef.current;
    if (!panel || !el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    for (const target of [panel, ...Array.from(panel.children)]) observer.observe(target);
    return () => observer.disconnect();
  }, [phone, ready]);

  function onScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  }

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Window-level so Escape closes the dialog wherever focus is; the shell's own Escape handler only hides the Health tip.
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.isComposing) onClose();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const card = detail?.card;

  return (
    <>
      {phone && <div className="cd-scrim" aria-hidden="true" onClick={onClose} />}
      <div
        ref={panelRef}
        role="dialog"
        aria-label={card ? undefined : "Card details"}
        aria-labelledby={card ? titleId : undefined}
        aria-modal={phone ? true : undefined}
        className={phone ? "cd sheet" : "cd"}
        data-kb={kb ? "" : undefined}
        onScroll={onScroll}
        style={sheetStyle(keyboard, phone)}
      >
        {phone && <SheetHandle onClose={onClose} />}
        <header className="cd-h">
          <div className="cd-top">
            <CardId id={cardId} />
            <button ref={closeRef} type="button" className="icon-btn" aria-label="Close card" title={phone ? undefined : "Close (Esc)"} onClick={onClose}>
              <CloseIcon />
            </button>
          </div>
          {card ? (
            <>
              <h2 id={titleId} className="cd-title" data-open={titleOpen ? "" : undefined} title={card.title}>
                <button type="button" className="cd-title-btn" aria-expanded={titleOpen} onClick={() => setTitleOpen((o) => !o)}>
                  <span className="cd-title-text">{card.title}</span>
                </button>
              </h2>
              <div className="cd-meta">
                <StatusPill status={card.status} />
                {card.assigneeRuntime !== null && <span className="chip-rt">{card.assigneeRuntime}</span>}
                <LeaseNote card={card} now={now} />
                <Stamp iso={card.updatedAt} now={now} prefix="Updated " />
              </div>
            </>
          ) : (
            !error && (
              <div aria-hidden="true">
                <span className="skel cd-skel-t" />
                <span className="skel cd-skel-m" />
              </div>
            )
          )}
        </header>
        <div ref={scrollRef} className="cd-scroll" onScroll={onScroll}>
          {detail && error !== null && (
            <p role="alert" className="bd-alert inset">
              <AlertIcon />
              <span>Could not refresh this card: {error}</span>
            </p>
          )}
          {detail ? (
            <>
              <CardDetails detail={detail} now={now} />
              <CardThread comments={detail.comments} now={now} />
            </>
          ) : error !== null ? (
            <div className="bd-notice fail">
              <AlertIcon />
              <p className="bd-notice-t">Could not load this card</p>
              <p role="alert" className="bd-notice-err">{error}</p>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  retrying.current = true;
                  setReload((n) => n + 1);
                }}
              >
                Try again
              </button>
            </div>
          ) : (
            <p role="status" className="sr-only">Loading card…</p>
          )}
        </div>
        {detail && <CommentBox key={detail.card.id} cardId={detail.card.id} touch={touch} onSent={showSent} onPosted={onPosted} />}
      </div>
    </>
  );
}
