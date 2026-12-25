import type { MouseEvent } from "react";
import { routeHash } from "../../router";
import type { LessonRow } from "../../types";
import { dayLabel } from "../Board/when";
import { type RowOverlay, isForgetting } from "../Health/actionState";
import { LessonActions } from "./LessonActions";
import { TAG_LABEL, cameBackText, projectLabel, recalledText } from "./lessonWords";

interface LessonRowItemProps {
  row: LessonRow;
  overlay: RowOverlay | undefined;
  onOpen: (id: string) => void;
}

function Meta({ row }: { row: LessonRow }) {
  const back = row.origin === "mistake";
  const cameBackAgain = row.cameBack !== null && row.cameBack.times > 0;
  return (
    <p className="ls-meta">
      {dayLabel(row.created)} · {projectLabel(row)} · {recalledText(row.retrievals)}
      {back && (
        <>
          {" · "}
          <span className={cameBackAgain ? "ls-back" : undefined}>{cameBackText(row.cameBack)}</span>
        </>
      )}
      {row.sourceWords !== null && ` · ${row.sourceWords}`}
    </p>
  );
}

const opensHere = (e: MouseEvent): boolean => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

export function LessonRowItem({ row, overlay, onOpen }: LessonRowItemProps) {
  const forgetting = isForgetting(overlay);
  const href = routeHash({ view: "health", projectKey: row.projectKey, memoryId: row.id });
  return (
    <li className={forgetting ? "ls-row forgetting" : "ls-row"} data-lesson-id={row.id}>
      <div className="ls-body">
        <span className="ls-tag">{TAG_LABEL[row.origin]}</span>
        {forgetting && <span className="flag wr">forgetting</span>}
        <a className="ls-text" href={href} data-link-id={row.id} onClick={(e) => opensHere(e) && onOpen(row.id)}>
          {row.content}
          {row.truncated && "…"}
        </a>
        <Meta row={row} />
      </div>
      <LessonActions row={row} overlay={overlay} />
    </li>
  );
}
