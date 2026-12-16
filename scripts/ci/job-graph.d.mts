export type JobGraph = Record<string, Record<string, string[]>>;
export interface RunJob {
  readonly name: string;
  readonly conclusion: string | null;
}

export function eventJobs(root: string, file: string, event: string): string[];
export function jobGraph(root?: string): JobGraph;
export function missingJobs(expected: readonly string[], runJobs: readonly RunJob[]): string[];
