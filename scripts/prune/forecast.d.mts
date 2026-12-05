import type { MutationReport } from './kill-matrix.mjs';

export interface PlanRow {
  file: string;
  line: number;
  status: string | null;
  tests: string[] | null;
}

export interface Plan {
  allTests: string[];
  mutants: PlanRow[];
}

export interface FolderForecast {
  folder: string;
  mutants: number;
  run: number;
  testFiles: number;
  hours: number;
}

export interface Forecast {
  perFileSeconds: number;
  concurrency: number;
  total: { mutants: number; run: number; hours: number };
  rows: FolderForecast[];
}

export function secondsPerFileRun(report: MutationReport): number;
export function folderOf(file: string): string;
export function forecast(plan: Plan, options: { perFileSeconds: number; concurrency: number }): Forecast;
