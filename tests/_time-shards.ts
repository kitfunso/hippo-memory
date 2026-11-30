import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

export type Timings = Readonly<Record<string, number>>;

const TIMINGS_FILE = 'tests/timings.json';

function median(values: readonly number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function assignShards(paths: readonly string[], timings: Timings, count: number): string[][] {
  const fallback = median(Object.values(timings));
  const weight = (path: string): number => Math.max(1, timings[path] ?? fallback);
  const ordered = [...new Set(paths)].sort((a, b) => weight(b) - weight(a) || byText(a, b));
  const loads = Array.from({ length: count }, () => 0);
  const shards: string[][] = Array.from({ length: count }, () => []);
  for (const path of ordered) {
    const lightest = loads.indexOf(Math.min(...loads));
    shards[lightest]!.push(path);
    loads[lightest]! += weight(path);
  }
  return shards;
}

export class TimeShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    // SAFETY: tests/timings.json is written by scripts/ci/test-timings.mjs as an object of path to integer ms.
    const timings = JSON.parse(readFileSync(resolve(root, TIMINGS_FILE), 'utf8')) as Timings;
    const pathOf = (spec: TestSpecification): string => relative(root, spec.moduleId).replaceAll('\\', '/');
    const mine = new Set(assignShards(files.map(pathOf), timings, shard.count)[shard.index - 1]);
    return files.filter((spec) => mine.has(pathOf(spec)));
  }
}
