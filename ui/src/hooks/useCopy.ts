import { useEffect, useState } from "react";

export interface Copier {
  copied: "" | "yes" | "no";
  copy: () => void;
}

/** Copies `text` to the clipboard; `copied` reads "yes" or "no" for 1.6 s, then clears. A browser that refuses the clipboard reads "no". */
export function useCopy(text: string): Copier {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  useEffect(() => {
    if (copied === "") return;
    const t = window.setTimeout(() => setCopied(""), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);
  function copy() {
    if (!navigator.clipboard) return setCopied("no");
    navigator.clipboard.writeText(text).then(() => setCopied("yes"), () => setCopied("no"));
  }
  return { copied, copy };
}
