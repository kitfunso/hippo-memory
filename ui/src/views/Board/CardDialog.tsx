import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CardComment, CardDetail } from "../../types.js";
import { fetchCardDetail, errorMessage } from "../../api/client.js";
import { useIsPhone } from "../../hooks/useMediaQuery.js";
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
  /** Gets the message count and newest message time of the thread this panel holds, each time it changes, so the board can update the card's tile. */
  onActivity: (cardId: string, count: number, lastAt: string | null) => void;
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

function sheetStyle(keyboard: number): React.CSSProperties | undefined {
  // With the keyboard up, the sheet fills the room above it; on a small phone 92% would leave no room for the thread.
  return keyboard === 0 ? undefined : { bottom: keyboard, height: `calc(100dvh - ${keyboard}px - 8px)` };
}

/** A card's title, status and messages with its composer: a side panel on desktop, a modal bottom sheet on phones. */
export function CardDialog({ cardId, refreshKey, onClose, onActivity }: CardDialogProps) {
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const titleId = useId();
  const phone = useIsPhone();
  const now = useNow(30_000);
  useFocusTrap(panelRef, phone);
  useBodyScrollLock(phone);
  const keyboard = useKeyboardInset(phone);

  // The stored comment shows at once, newest first as the server orders them; the reload brings agents' own.
  function showSent(comment: CardComment) {
    pinned.current = true;
    setDetail((d) => d && { ...d, comments: [comment, ...d.comments] });
    setReload((n) => n + 1);
  }

  // The server lists newest first, so the first comment is the newest.
  const comments = detail?.comments;
  useEffect(() => {
    if (comments) onActivity(cardId, comments.length, comments[0]?.createdAt ?? null);
  }, [cardId, comments, onActivity]);

  useEffect(() => {
    let ignore = false;
    setError(null);
    fetchCardDetail(cardId)
      .then((result) => {
        if (!ignore) setDetail(result);
      })
      .catch((err) => {
        if (!ignore) setError(errorMessage(err));
      });
    return () => {
      ignore = true;
    };
  }, [cardId, refreshKey, reload]);

  // Open on the newest message, and follow the thread down only while the reader is at the bottom or just sent.
  const count = detail?.comments.length ?? -1;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && count >= 0 && pinned.current) el.scrollTop = el.scrollHeight;
  }, [count]);

  // A keyboard, an error row or a taller composer shrinks the thread; a reader at the bottom stays there.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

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
        data-kb={phone && keyboard > 0 ? "" : undefined}
        style={phone ? sheetStyle(keyboard) : undefined}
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
              <h2 id={titleId} className="cd-title" title={card.title}>{card.title}</h2>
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
              <button type="button" className="btn" onClick={() => setReload((n) => n + 1)}>Try again</button>
            </div>
          ) : (
            <p role="status" className="sr-only">Loading card…</p>
          )}
        </div>
        {detail && <CommentBox key={detail.card.id} cardId={detail.card.id} phone={phone} onSent={showSent} />}
      </div>
    </>
  );
}
