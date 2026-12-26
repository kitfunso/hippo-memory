import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { AlertIcon } from "../../components/icons.js";

// The server's cap on a comment and on a typed answer.
const TEXT_MAX = 1000;

/** Unsent text by draft key for the page session, so closing a box never loses it. */
export const drafts = new Map<string, string>();

interface MessageBoxProps {
  draftKey: string;
  /** The form's accessible name. */
  label: string;
  placeholder: string;
  touch: boolean;
  autoFocus?: boolean;
  /** Gets the trimmed text; a rejection keeps it in the box with the error and Retry. */
  send: (text: string) => Promise<void>;
}

/** A message box: idle, sending, failed with Retry (text stays), sent (clears); Enter sends unless a finger is the main pointer. */
export function MessageBox({ draftKey, label, placeholder, touch, autoFocus, send }: MessageBoxProps) {
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const over = text.trim().length - TEXT_MAX;
  const blocked = text.trim() === "" || over > 0;

  useEffect(() => {
    if (text === "") drafts.delete(draftKey);
    else drafts.set(draftKey, text);
  }, [draftKey, text]);

  // Grows with the text from one line; the CSS max-height stops it at five, then it scrolls.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  async function submit() {
    if (sending || blocked) return;
    setSending(true);
    setError(null);
    setNote("");
    // Cleared before the request, so a box reopened mid-send starts empty and cannot send twice.
    drafts.delete(draftKey);
    try {
      await send(text.trim());
      setText("");
      setNote("Message sent");
    } catch (err) {
      // A box reopened mid-send may hold a newer draft; that one wins.
      if (!drafts.has(draftKey)) drafts.set(draftKey, text);
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  // A touch keyboard's Enter adds a line; the Send button is the thumb's way to send.
  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (touch || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  }

  return (
    <form
      aria-label={label}
      className="cmp"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {error !== null && (
        <div role="alert" className="cmp-err">
          <AlertIcon />
          <span className="cmp-err-t">Could not send: {error}</span>
          <button type="button" className="btn sm" onClick={() => void submit()} disabled={sending}>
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
          autoFocus={autoFocus}
          rows={1}
          placeholder={placeholder}
          aria-describedby={touch ? undefined : `${id}-hint`}
          aria-invalid={error !== null || over > 0}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="btn primary sm cmp-send" disabled={sending || blocked} aria-busy={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      {over > 0 && (
        <div role="alert" className="cmp-hint over">
          {over === 1 ? "1 character" : `${over} characters`} too long. The limit is {TEXT_MAX}.
        </div>
      )}
      {!touch && (
        <div id={`${id}-hint`} className="cmp-hint">Enter sends. Shift+Enter adds a line.</div>
      )}
      <span role="status" className="sr-only">{note}</span>
    </form>
  );
}
