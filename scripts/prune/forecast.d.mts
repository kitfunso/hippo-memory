import type { MutationReport } from './kill-matrix.mjs';

export interface PlanRow {
  file: string;
  status: string | null;
  tests: string[];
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
export function forecast(plan: PlanRow[], options: { perFileSeconds: number; concurrency: number }): Forecast;
