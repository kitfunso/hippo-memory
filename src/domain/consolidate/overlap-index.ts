// All-pairs overlap join: counts shared tokens through an inverted index, so no pair compares its sets.

/**
 * Maps i to each j > i, ascending, that shares a token with set i and whose Jaccard overlap with it
 * is at least `threshold`.
 */
export function overlapPartners(
  sets: readonly ReadonlySet<string>[],
  threshold = 0,
): (i: number) => number[] {
  const postings = new Map<string, number[]>();
  sets.forEach((set, i) => {
    for (const t of set) {
      const list = postings.get(t);
      if (list) list.push(i);
      else postings.set(t, [i]);
    }
  });

  const shared = new Uint32Array(sets.length);
  return (i) => {
    const met: number[] = [];
    for (const t of sets[i]) {
      const list = postings.get(t) ?? [];
      for (let k = list.length - 1; k >= 0 && list[k] > i; k--) {
        if (shared[list[k]]++ === 0) met.push(list[k]);
      }
    }
    const found = met.filter(
      (j) => shared[j] / (sets[i].size + sets[j].size - shared[j]) >= threshold,
    );
    for (const j of met) shared[j] = 0;
    return found.sort((a, b) => a - b);
  };
}
