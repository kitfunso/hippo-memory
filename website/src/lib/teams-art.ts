// Build-time shapes for the /teams console pictures: seeded, so every build draws the same page and no script draws anything.
type Rnd = () => number;

export const rng = (seed: number): Rnd => {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const shuffle = <T>(a: T[], rnd: Rnd): T[] => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** 100 lines, exactly `tall` of them tall: the rarer kind is spread evenly with a little jitter. */
export function stripPaths(tall: number, rnd: Rnd) {
  const few = Math.min(tall, 100 - tall);
  const rare = new Set(Array.from({ length: few }, (_, i) => Math.floor(((i + 0.12 + rnd() * 0.76) * 100) / few)));
  let t = '';
  let s = '';
  let count = 0;
  for (let i = 0; i < 100; i++) {
    if (rare.has(i) === tall < 50) { t += `M${i + 0.5} 0V100`; count++; } else s += `M${i + 0.5} 86V100`;
  }
  if (count !== tall) throw new Error(`strip: wanted ${tall} tall lines, drew ${count}`);
  return { tall: t, short: s };
}

/** One path of unit squares per tone. `at(i)` gives the cell's column and row; `tone(i)` names the path it joins. */
export function cellPaths(n: number, size: number, at: (i: number) => [number, number], tone: (i: number) => string) {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const [x, y] = at(i);
    out[tone(i)] = (out[tone(i)] ?? '') + `M${x} ${y}h${size}v${size}h-${size}z`;
  }
  return out;
}

/** The 540 memories of the example store as tone names: heat 0 to 4 by repository, and Tom's cells in mint. */
export function storeTones(repos: readonly number[], tom: readonly number[], rnd: Rnd): string[] {
  return repos.flatMap((count, r) => {
    const heat = Array.from({ length: count }, (_, i): string => {
      const x = rnd() + 0.16 * Math.sin(i / 9 + r * 2);
      return x < 0.14 ? 't0' : x < 0.5 ? 't1' : x < 0.96 ? 't2' : 't3';
    });
    shuffle(Array.from({ length: count }, (_, i) => i), rnd).slice(0, tom[r]).forEach((i) => { heat[i] = 'tom'; });
    return heat;
  });
}

/** Days 2 to 6 of the pilot: 168 sessions a day, one in five (the cyan ones) run without hippo. */
export const holdoutDays = (days: number, rnd: Rnd): boolean[][] =>
  Array.from({ length: days }, () => shuffle(Array.from({ length: 168 }, (_, i) => i < 34), rnd));
