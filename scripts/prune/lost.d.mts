import type { MutationReport } from './kill-matrix.mjs';

export interface LostMutant {
  key: string;
  from: string;
  to: string;
}

export interface LostReport {
  moves: Record<string, number>;
  lost: LostMutant[];
  unverified: LostMutant[];
}

export function lostMutants(before: MutationReport, after: MutationReport): LostReport;
