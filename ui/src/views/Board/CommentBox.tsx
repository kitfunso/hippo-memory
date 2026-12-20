import { useId, useState } from "react";
import type { CardComment } from "../../types.js";
import { errorMessage, postCardComment } from "../../api/client.js";

// The server's cap on a comment.
const COMMENT_MAX = 1000;
const MAX_ROWS = 6;

interface CommentBoxProps {
  cardId: string;
  phone: boolean;
  /** Gets the stored comment, so the dialog can show it before its reload lands. */
  onSent: (comment: CardComment) => void;
}

/** The card's message box, pinned to the bottom of the panel or sheet: idle, sending, failed with
 * Retry (the text stays), sent (the box clears). Enter sends on desktop; Shift+Enter adds a line. */
export function CommentBox({ cardId, phone, onSent }: CommentBoxProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const id = useId();
  const empty = text.trim() === "";

  async function send() {
    if (sending || empty) return;
    setSending(true);
    setError(null);
    setNote("");
    try {
      const comment = await postCardComment(cardId, text.trim());
      setText("");
      setNote("Message sent");
      onSent(comment);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  // A phone keyboard's Enter adds a line; the Send button is the thumb's way to send.
  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (phone || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send();
  }

  return (
    <form
      aria-label="Message on this card"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      style={phone ? barSheetStyle : barStyle}
    >
      <label htmlFor={`${id}-text`} style={labelStyle}>Message</label>
      <div style={rowStyle}>
        <textarea
          id={`${id}-text`}
          value={text}
          readOnly={sending}
          maxLength={COMMENT_MAX}
          rows={Math.min(MAX_ROWS, Math.max(2, text.split("\n").length))}
          placeholder="Write to the agent on this card"
          aria-describedby={phone ? undefined : `${id}-hint`}
          aria-invalid={error !== null}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          style={phone ? textSheetStyle : textStyle}
        />
        <button type="submit" className="btn primary sm" disabled={sending || empty} style={sendStyle}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      {!phone && (
        <div id={`${id}-hint`} style={hintStyle}>Enter sends. Shift+Enter adds a line.</div>
      )}
      {error !== null && (
        <div role="alert" style={errorStyle}>
          <span>Could not send: {error}</span>
          <button type="button" className="btn sm" onClick={() => void send()} disabled={sending}>
            Retry
          </button>
        </div>
      )}
      <span role="status" className="sr-only">{note}</span>
    </form>
  );
}

// Sticky, so the box stays in reach however long the card is.
const barStyle: React.CSSProperties = {
  position: "sticky", bottom: 0, background: "var(--surface)", borderTop: "1px solid var(--line)",
  padding: "12px 24px 16px",
};

// The home indicator on a notched phone would sit over the Send button.
const barSheetStyle: React.CSSProperties = {
  ...barStyle, padding: "12px 16px calc(12px + env(safe-area-inset-bottom, 0px))",
};

const labelStyle: React.CSSProperties = {
  display: "block", color: "var(--text-3)", fontSize: 12, fontFamily: "var(--mono)", textTransform: "uppercase",
  marginBottom: 6,
};

const rowStyle: React.CSSProperties = { display: "flex", gap: 8, alignItems: "flex-end" };

const textStyle: React.CSSProperties = {
  flex: 1, minWidth: 0, resize: "none", minHeight: 44, padding: "10px 12px",
  background: "var(--surface)", color: "var(--text)", border: "1px solid var(--line-2)", borderRadius: 6,
  fontFamily: "var(--sans)", fontSize: 14, lineHeight: 1.45,
};

// 16 px stops iOS zooming the page when the box takes focus.
const textSheetStyle: React.CSSProperties = { ...textStyle, fontSize: 16 };

const sendStyle: React.CSSProperties = { minWidth: 88, justifyContent: "center" };

const hintStyle: React.CSSProperties = { color: "var(--text-3)", fontSize: 12, marginTop: 6 };

const errorStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8,
  padding: "4px 4px 4px 12px", background: "var(--risk-weak)", color: "var(--risk)", borderRadius: 6, fontSize: 13,
};
