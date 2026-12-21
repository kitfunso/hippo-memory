import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CardComment } from "../../types.js";
import { errorMessage, postCardComment } from "../../api/client.js";
import { AlertIcon } from "../../components/icons.js";

// The server's cap on a comment.
const COMMENT_MAX = 1000;

// Unsent text by card id for the page session, so closing the panel (Escape) never loses a draft.
const drafts = new Map<string, string>();

interface CommentBoxProps {
  cardId: string;
  touch: boolean;
  /** Gets the stored comment, so the dialog can show it before its reload lands. */
  onSent: (comment: CardComment) => void;
  /** Called on success even after the panel has closed, so the board can reload its list. */
  onPosted: () => void;
}

/** The card's message box: idle, sending, failed with Retry (text stays), sent (clears); Enter sends unless a finger is the main pointer. */
export function CommentBox({ cardId, touch, onSent, onPosted }: CommentBoxProps) {
  const [text, setText] = useState(() => drafts.get(cardId) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const empty = text.trim() === "";

  useEffect(() => {
    if (text === "") drafts.delete(cardId);
    else drafts.set(cardId, text);
  }, [cardId, text]);

  // Grows with the text from one line; the CSS max-height stops it at five, then it scrolls.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  async function send() {
    if (sending || empty) return;
    setSending(true);
    setError(null);
    setNote("");
    // Cleared before the request, so a panel reopened mid-send starts empty and cannot send twice.
    drafts.delete(cardId);
    try {
      const comment = await postCardComment(cardId, text.trim());
      setText("");
      setNote("Message sent");
      onSent(comment);
      onPosted();
    } catch (err) {
      // A panel reopened mid-send may hold a newer draft; that one wins.
      if (!drafts.has(cardId)) drafts.set(cardId, text);
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  // A touch keyboard's Enter adds a line; the Send button is the thumb's way to send.
  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (touch || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send();
  }

  return (
    <form
      aria-label="Message on this card"
      className="cmp"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {error !== null && (
        <div role="alert" className="cmp-err">
          <AlertIcon />
          <span className="cmp-err-t">Could not send: {error}</span>
          <button type="button" className="btn sm" onClick={() => void send()} disabled={sending}>
            Retry
          </button>
        </div>
      )}
      <label htmlFor={`${id}-text`} className="sr-only">Message</label>
      <div className="cmp-box" data-invalid={error !== null || undefined}>
        <textarea
          ref={boxRef}
          id={`${id}-text`}
          className="cmp-text"
          value={text}
          readOnly={sending}
          maxLength={COMMENT_MAX}
          rows={1}
          placeholder="Write to the agent on this card"
          aria-describedby={touch ? undefined : `${id}-hint`}
          aria-invalid={error !== null}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="btn primary sm cmp-send" disabled={sending || empty} aria-busy={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      {!touch && (
        <div id={`${id}-hint`} className="cmp-hint">Enter sends. Shift+Enter adds a line.</div>
      )}
      <span role="status" className="sr-only">{note}</span>
    </form>
  );
}
