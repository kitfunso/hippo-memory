export interface NeedResult {
  readonly result?: string;
  readonly outputs?: Readonly<Record<string, string>>;
}
export interface RunJob {
  readonly name: string;
  readonly conclusion: string | null;
}

export const JOBS: readonly string[];
export const LEGS: { readonly pull_request: readonly string[]; readonly other: readonly string[] };
export const SKIPPABLE: { readonly pull_request: readonly string[]; readonly other: readonly string[] };
export function gateProblems(needs: Readonly<Record<string, NeedResult>>, eventName: string | undefined): string[];
export function legProblems(
  runJobs: readonly RunJob[],
  needs: Readonly<Record<string, NeedResult>>,
  eventName: string | undefined,
): string[];
