export interface DiscoverCounts {
  commit: string;
  fixed: number;
  security: number;
  fragments: number;
  commits: number;
  issues: number | null;
}

export const FROZEN_COMMIT: string;
export const SHIPPED_PATHS: readonly string[];
export const FIX_WORDS: string;

export function bulletsUnder(markdown: string, names: readonly string[]): number;
export function discover(root: string, opts?: { commit?: string; offline?: boolean }): DiscoverCounts;
export function formatCounts(counts: DiscoverCounts): string;
