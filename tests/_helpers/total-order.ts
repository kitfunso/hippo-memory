type Compare<T> = (a: T, b: T) => number;

export const SIX_OF_TWO_KEYS: readonly (readonly number[])[] = [
  [0, 0],
  [0, 1],
  [1, 0],
  [1, 1],
  [2, 0],
  [2, 1],
];

export const SIX_OF_THREE_KEYS: readonly (readonly number[])[] = [
  [0, 0, 0],
  [0, 0, 1],
  [0, 1, 0],
  [1, 0, 0],
  [1, 1, 0],
  [1, 1, 1],
];

export function product(sizes: readonly number[]): number[][] {
  return sizes.reduce<number[][]>(
    (rows, size) => rows.flatMap((row) => Array.from({ length: size }, (_, i) => [...row, i])),
    [[]],
  );
}

function selections<T>(items: readonly T[], visit: (picked: readonly T[]) => void): void {
  const picked: T[] = [];
  const used = items.map(() => false);
  const extend = (): void => {
    if (picked.length > 0) visit(picked);
    items.forEach((item, i) => {
      if (used[i]) return;
      used[i] = true;
      picked.push(item);
      extend();
      picked.pop();
      used[i] = false;
    });
  };
  extend();
}

export function diagonalViolations<T>(compare: Compare<T>, grid: readonly T[], show: (item: T) => string): string[] {
  return grid
    .filter((row) => compare(row, row) !== 0)
    .map((row) => `compare(${show(row)}, itself) = ${compare(row, row)}`);
}

function pairViolations<T>(compare: Compare<T>, grid: readonly T[], show: (item: T) => string): string[] {
  const found: string[] = [];
  for (const a of grid) {
    for (const b of grid) {
      if (a === b) continue;
      const ab = compare(a, b);
      const ba = compare(b, a);
      if (ab === 0) found.push(`${show(a)} and ${show(b)} compare equal`);
      if (Math.sign(ab) !== -Math.sign(ba)) found.push(`compare(${show(a)}, ${show(b)}) = ${ab}, reversed ${ba}`);
    }
  }
  return found;
}

function tripleViolations<T>(compare: Compare<T>, grid: readonly T[], show: (item: T) => string): string[] {
  const found: string[] = [];
  for (const a of grid) {
    for (const b of grid) {
      if (a === b || compare(a, b) >= 0) continue;
      for (const c of grid) {
        if (c !== a && c !== b && compare(b, c) < 0 && compare(a, c) >= 0) {
          found.push(`${show(a)} < ${show(b)} < ${show(c)}, yet not ${show(a)} < ${show(c)}`);
        }
      }
    }
  }
  return found;
}

function orderingViolations<T>(compare: Compare<T>, six: readonly T[], show: (item: T) => string): string[] {
  const found: string[] = [];
  const rank = new Map([...six].sort(compare).map((item, i) => [item, i]));
  selections(six, (picked) => {
    const sorted = [...picked].sort(compare);
    const expected = [...picked].sort((a, b) => rank.get(a)! - rank.get(b)!);
    if (sorted.some((item, i) => item !== expected[i])) {
      found.push(`input ${picked.map(show).join(' ')} sorted to ${sorted.map(show).join(' ')}`);
    }
  });
  return found;
}

export function orderViolations<T>(
  compare: Compare<T>,
  grid: readonly T[],
  six: readonly T[],
  show: (item: T) => string,
): string[] {
  return [
    ...pairViolations(compare, grid, show),
    ...tripleViolations(compare, grid, show),
    ...orderingViolations(compare, six, show),
  ].slice(0, 5);
}
