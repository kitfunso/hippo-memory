import { useEffect, useMemo } from "react";
import type { LessonsPage } from "../../types";
import { useActions } from "../Health/actions";
import { settledAt } from "../Health/actionState";

export function useLessonHold(page: LessonsPage | null): readonly string[] {
  const { bindList, release, overlay } = useActions();
  const ids = useMemo(() => page?.rows.map((r) => r.id) ?? [], [page]);

  useEffect(() => {
    bindList(ids);
  }, [ids, bindList]);
  useEffect(() => () => bindList(null), [bindList]);

  useEffect(() => {
    if (!page || overlay.size === 0) return;
    for (const row of page.rows) {
      const settled = settledAt(overlay.get(row.id));
      if (settled !== undefined && page.snapshotId >= settled) release(row.id, page.snapshotId);
    }
  }, [page, overlay, release]);

  return ids;
}
