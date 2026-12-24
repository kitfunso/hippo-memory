import { useCopy } from "../../hooks/useCopy";
import type { LessonRow } from "../../types";
import { useActions } from "../Health/actions";
import { type RowOverlay, isForgetting, pinnedOf } from "../Health/actionState";
import { guardPrompt } from "./guardPrompt";

interface LessonActionsProps {
  row: LessonRow;
  overlay: RowOverlay | undefined;
}

function CopyGuardPrompt({ row }: { row: LessonRow }) {
  const { copied, copy } = useCopy(guardPrompt(row));
  return (
    <button type="button" className="btn" onClick={copy}>
      {copied === "yes" ? "Copied" : copied === "no" ? "Could not copy" : "Copy guard prompt"}
    </button>
  );
}

export function LessonActions({ row, overlay }: LessonActionsProps) {
  const actions = useActions();
  const pinned = pinnedOf(overlay) ?? row.pinned;
  const forgetting = isForgetting(overlay);
  return (
    <div className="ls-acts">
      <CopyGuardPrompt row={row} />
      <button
        type="button"
        className="btn"
        aria-pressed={pinned}
        aria-disabled={forgetting}
        onClick={() => {
          if (!forgetting) actions.pin(row.id, !pinned, row.projectKey);
        }}
      >
        {pinned ? "Unpin" : "Pin"}
      </button>
      <button
        type="button"
        className="btn"
        aria-disabled={forgetting}
        onClick={() => {
          if (!forgetting) actions.forget(row.id, row.projectKey);
        }}
      >
        {forgetting ? "Forgetting" : "Forget"}
      </button>
    </div>
  );
}
