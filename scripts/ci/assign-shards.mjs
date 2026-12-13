function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function weigher(timings) {
  const fallback = median(Object.values(timings));
  return (path) => Math.max(1, timings[path] ?? fallback);
}

export function assignShards(paths, timings, count) {
  const weight = weigher(timings);
  const ordered = [...new Set(paths)].sort((a, b) => weight(b) - weight(a) || byText(a, b));
  const loads = Array.from({ length: count }, () => 0);
  const shards = Array.from({ length: count }, () => []);
  for (const path of ordered) {
    const lightest = loads.indexOf(Math.min(...loads));
    shards[lightest].push(path);
    loads[lightest] += weight(path);
  }
  return shards;
}

export function shardLoads(shards, timings) {
  const weight = weigher(timings);
  return shards.map((shard) => shard.reduce((sum, path) => sum + weight(path), 0));
}
