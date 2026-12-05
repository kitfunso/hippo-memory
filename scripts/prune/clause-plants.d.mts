import type { MutationReport, VitestJsonReport } from './kill-matrix.mjs';

export interface Statement {
  sql: string;
  sites: Set<string>;
  cases: Set<string>;
  invalid: Record<string, string>;
}

export interface Plant {
  file: string;
  location: { start: { line: number; column: number }; end: { line: number; column: number } };
  replacement: string;
  plant: { sql: string; variant: string; op: string; clause: string; sites: string[] };
}

export interface PlantRun {
  timedOut: boolean;
  limitMs: number;
  applied: boolean;
  results: Map<string, string> | null;
}

export interface PlantOutcome {
  status: string;
  statusReason?: string;
  killedBy: string[];
  coveredBy?: string[];
}

export interface AloneVerdict {
  id: string;
  killed?: boolean;
  how?: 'hung' | 'failed';
  error?: string;
}

export function caseResults(report: VitestJsonReport, root: string): Map<string, string>;
export function readDiscovery(lines: string[]): Map<string, Statement>;
export function plantsOf(statements: Map<string, Statement>): Plant[];
export function judgePlant(run: PlantRun, baseline: Map<string, string>, files: Set<string>): PlantOutcome;
export function judgeAlone(run: PlantRun, id: string): AloneVerdict;
export function splitVerdict(alone: AloneVerdict[]): PlantOutcome;
export function reusedPlants(report: MutationReport, blockingOnly: boolean): Plant[];
export function buildReport(input: {
  root: string;
  plants: Plant[];
  outcomes: (PlantOutcome & { coveredBy: string[] })[];
  baseline: Map<string, string>;
  area: string[];
  testFiles: string[];
}): MutationReport;
