import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { assignShards, type Timings } from '../scripts/ci/assign-shards.mjs';
import { moduleKey } from '../scripts/ci/timings-reporter.mjs';

const TIMINGS_FILE = 'tests/timings.json';

export class TimeShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    // SAFETY: tests/timings.json is written by scripts/ci/timings-reporter.mjs as an object of path to integer ms.
    const timings = JSON.parse(readFileSync(resolve(root, TIMINGS_FILE), 'utf8')) as Timings;
    const pathOf = (spec: TestSpecification): string => moduleKey(root, spec.moduleId);
    const mine = new Set(assignShards(files.map(pathOf), timings, shard.count)[shard.index - 1]);
    return files.filter((spec) => mine.has(pathOf(spec)));
  }
}
