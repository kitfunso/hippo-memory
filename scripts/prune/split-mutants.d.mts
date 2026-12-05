import type { AloneVerdict, PlantOutcome } from './clause-plants.mjs';
import type { MutationReport } from './kill-matrix.mjs';

export interface BlockingMutant {
  file: string;
  id: string;
  atLoad: boolean;
  cases: string[];
}

export function blockingMutants(report: MutationReport): BlockingMutant[];
export function orderCases(cases: string[], preferred: Set<string>): string[];
export function settle(
  cases: string[],
  runAlone: (id: string, k: number) => Promise<AloneVerdict>,
): Promise<PlantOutcome | null>;
export function settledReport(report: MutationReport, outcomes: Map<string, PlantOutcome>): MutationReport;
