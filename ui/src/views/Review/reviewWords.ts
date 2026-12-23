import type { ReviewItem } from "../../types";

const MARKS: readonly (readonly [RegExp, string])[] = [
  [/^(?:pattern|tag):(.*)$/, "reads as an instruction ($1)"],
  [/^outside-author:(.*)$/, "written by an outside author ($1)"],
  [/^learned: revert$/, "learned from a revert"],
  [/^learned: codeowners$/, "learned from a change of code owners"],
];

const plainPart = (part: string): string => MARKS.reduce((text, [mark, words]) => text.replace(mark, words), part);

/** Why the item waits; a promotion says where it comes from and goes to. */
export function reasonWords({ kind, reason, source, originalScope }: ReviewItem): string {
  if (kind === "promotion" && source) {
    const from = source.project ? `project ${source.project}` : "no project";
    return `from ${from}, scope ${source.scope ?? "company"}, to ${originalScope ?? "company"}, asked by ${source.askedBy}`;
  }
  return reason.replace(/^(sleep-audit|sleep-merge|promotion): /, "").split("; ").map(plainPart).join(", ");
}
