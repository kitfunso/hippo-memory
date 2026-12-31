import type { CardComment } from "../../types.js";
import { postCardComment } from "../../api/client.js";
import { MessageBox } from "./MessageBox.js";

// The server's cap on a card comment.
const COMMENT_MAX = 10_000;

interface CommentBoxProps {
  cardId: string;
  touch: boolean;
  /** Gets the stored comment, so the dialog can show it before its reload lands. */
  onSent: (comment: CardComment) => void;
  /** Called on success even after the panel has closed, so the board can reload its list. */
  onPosted: () => void;
}

/** The card's message box; closing the panel (Escape) never loses a draft. */
export function CommentBox({ cardId, touch, onSent, onPosted }: CommentBoxProps) {
  async function send(text: string) {
    const comment = await postCardComment(cardId, text);
    onSent(comment);
    onPosted();
  }

  return <MessageBox draftKey={cardId} label="Message on this card" placeholder="Write to the agent on this card" touch={touch} max={COMMENT_MAX} send={send} />;
}
