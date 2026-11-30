export type JobGraph = Record<string, Record<string, string[]>>;
export interface RunJob {
  readonly name: string;
  readonly conclusion: string | null;
}

export function jobGraph(root?: string): JobGraph;
export function missingJobs(expected: readonly string[], runJobs: readonly RunJob[]): string[];
