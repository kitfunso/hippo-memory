export const matches = (d, q) => !q || d.text.includes(q);

const walkOf = (picked, cells, info, q) =>
  [...picked, ...cells.filter((c) => !picked.includes(c))].filter((c) => matches(info.get(c), q));

export const firstMatch = (picked, cells, info, q) => walkOf(picked, cells, info, q)[0] ?? null;

export const nextPick = (picked, cells, info, q, pick) => {
  const walk = walkOf(picked, cells, info, q);
  return walk.length ? walk[(walk.indexOf(pick) + 1) % walk.length] : null;
};

export const chipPick = (name, picked, cells, info, q) => {
  const own = (c) => info.get(c).author === name;
  const [mine, all] = [picked.filter(own), cells.filter(own)];
  const hit = firstMatch(mine, all, info, q);
  if (hit || !all.length) return { pick: hit, q };
  return { pick: firstMatch(mine, all, info, ''), q: '' };
};
