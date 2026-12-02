import type { LessonRow } from "../../types";
import { useActions } from "../Health/actions";
import { type RowOverlay, isForgetting, pinnedOf } from "../Health/actionState";

interface LessonActionsProps {
  row: LessonRow;
  overlay: RowOverlay | undefined;
}

export function LessonActions({ row, overlay }: LessonActionsProps) {
  const actions = useActions();
  const pinned = pinnedOf(overlay) ?? row.pinned;
  const forgetting = isForgetting(overlay);
  return (
    <div className="ls-acts">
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
