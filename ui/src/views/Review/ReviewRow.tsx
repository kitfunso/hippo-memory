import { useId, useState } from "react";
import type { ReviewBody, ReviewVerb } from "../../api/client";
import { AlertIcon, CheckIcon, CloseIcon } from "../../components/icons";
import type { ReviewItem } from "../../types";
import { dayLabel } from "../Board/when";
import { reasonWords } from "./reviewWords";

interface ReviewRowProps {
  item: ReviewItem;
  busy: boolean;
  failure: string | undefined;
  onDecide: (item: ReviewItem, verb: ReviewVerb, body: ReviewBody) => void;
}

type Box = "edit" | "merge";

// aria-disabled, never disabled: a disabled button would drop the keyboard focus the click left on it.
function Act({ label, off, onClick, primary, expanded }: { label: string; off: boolean; onClick: () => void; primary?: boolean; expanded?: boolean }) {
  return (
    <button
      type="button"
      className={primary ? "btn primary" : "btn"}
      aria-disabled={off || undefined}
      aria-expanded={expanded}
      // The second click of a double click lands on the next row once the first row has left.
      onClick={(e) => e.detail <= 1 && !off && onClick()}
    >
      {primary && <CheckIcon />}
      {label === "Reject" && <CloseIcon />}
      {label}
    </button>
  );
}

function Decide({ item, busy, onDecide }: Omit<ReviewRowProps, "failure">) {
  const [box, setBox] = useState<Box | null>(null);
  // Null until the person types, so the box shows the text as the last read gave it.
  const [typed, setTyped] = useState<string | null>(null);
  const [into, setInto] = useState("");
  const textId = useId();
  const intoId = useId();
  const text = typed ?? item.content ?? "";
  const stale = item.sourceChanged === true;
  const off = busy || stale;
  const sendOff = off || text.trim() === "" || (box === "merge" && into.trim() === "");
  const toggle = (next: Box) => setBox(box === next ? null : next);
  const send = () => onDecide(item, box!, box === "merge" ? { into: into.trim(), content: text } : { content: text });

  return (
    <>
      <div className="rv-acts">
        <Act label="Approve" primary off={off} onClick={() => onDecide(item, "approve", {})} />
        <Act label="Reject" off={busy} onClick={() => onDecide(item, "reject", {})} />
        <Act label="Edit" off={off} expanded={box === "edit"} onClick={() => toggle("edit")} />
        <Act label="Merge" off={off} expanded={box === "merge"} onClick={() => toggle("merge")} />
      </div>
      {box !== null && (
        <div className="rv-box">
          <label htmlFor={textId}>{box === "merge" ? "Text that replaces both memories" : "Text"}</label>
          <textarea id={textId} rows={6} autoFocus value={text} onChange={(e) => setTyped(e.target.value)} />
          {box === "merge" && (
            <>
              <label htmlFor={intoId}>Id of the live memory</label>
              <input id={intoId} className="ctl mono" value={into} onChange={(e) => setInto(e.target.value)} />
            </>
          )}
          <Act label="Send" primary off={sendOff} onClick={send} />
        </div>
      )}
    </>
  );
}

export function ReviewRowItem({ item, busy, failure, onDecide }: ReviewRowProps) {
  // A personal row of another person comes with no text at all.
  const hidden = item.content === undefined && item.leadIn === undefined;
  return (
    <li className="rv-row" data-review-id={item.id} tabIndex={-1}>
      <div className="rv-top">
        <span className={item.kind === "junk" ? "rv-kind junk" : "rv-kind"}>{item.kind}</span>
        <span className="rv-why">{reasonWords(item)}</span>
        {item.sourceChanged && <span className="flag cf">source changed</span>}
      </div>
      {item.leadIn && <p className="rv-text rv-lead">{item.leadIn}</p>}
      <p className="rv-text">{hidden ? "This text belongs to one person." : item.content}</p>
      <p className="rv-meta">
        {item.kind !== "promotion" && `${item.originalScope === null ? "no scope" : `scope ${item.originalScope}`} · `}
        {dayLabel(item.quarantinedAt)} · <span className="mono">{item.id}</span>
      </p>
      {!hidden && <Decide item={item} busy={busy} onDecide={onDecide} />}
      {failure !== undefined && (
        <div className="rv-alert" role="alert">
          <AlertIcon />
          <span>{failure}</span>
        </div>
      )}
    </li>
  );
}
