export interface DiscoverCounts {
  commit: string;
  fixed: number;
  security: number;
  fragments: number;
  commits: number;
  issues: number | null;
  liveIssues: number | null;
}

export const FROZEN_COMMIT: string;
export const ISSUE_SNAPSHOT: string;
export const SHIPPED_PATHS: readonly string[];
export const FIX_WORDS: string;

export function bulletsUnder(markdown: string, names: readonly string[]): number;
export function discover(root: string, opts?: { commit?: string; live?: boolean }): DiscoverCounts;
export function formatCounts(counts: DiscoverCounts): string;
