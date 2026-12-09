export type Timings = Readonly<Record<string, number>>;

export function assignShards(paths: readonly string[], timings: Timings, count: number): string[][];
export function shardLoads(shards: readonly (readonly string[])[], timings: Timings): number[];
