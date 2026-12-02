export interface NeedResult {
  readonly result?: string;
}

export const SKIPPABLE: { readonly pull_request: readonly string[]; readonly other: readonly string[] };
export function gateProblems(needs: Readonly<Record<string, NeedResult>>, eventName: string | undefined): string[];
