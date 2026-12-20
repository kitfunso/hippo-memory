export const matches = (d, q) => !q || d.text.includes(q);

export const firstMatch = (picked, cells, info, q) => {
  const hit = (c) => matches(info.get(c), q);
  return picked.find(hit) ?? cells.find(hit) ?? null;
};

export const nextPick = (picked, cells, info, q, pick) => {
  const walk = q ? cells.filter((c) => matches(info.get(c), q)) : picked;
  return walk.length ? walk[(walk.indexOf(pick) + 1) % walk.length] : null;
};
